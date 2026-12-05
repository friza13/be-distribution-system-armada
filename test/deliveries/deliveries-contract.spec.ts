import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateDeliveryDto } from '../../src/modules/deliveries/dto/create-delivery.dto';
import { AssignDeliveryDto } from '../../src/modules/deliveries/dto/assign-delivery.dto';
import { FailStopDto } from '../../src/modules/deliveries/dto/stop-status.dto';
import { DeliveriesService } from '../../src/modules/deliveries/services/deliveries.service';
import { DeliveryStopsService } from '../../src/modules/deliveries/services/delivery-stops.service';

describe('Deliveries Contract & Fail Override', () => {
  describe('DTO validation', () => {
    it('accepts customerName, notes, and stop contactPerson/contactPhone on CreateDeliveryDto', async () => {
      const dto = plainToInstance(CreateDeliveryDto, {
        deliveryCode: 'DEL-001',
        customerName: 'PT Sumber Makmur',
        notes: 'Fragile cargo',
        items: [{ itemCode: 'ITM-1', itemName: 'Box', quantity: 1, unit: 'BOX' }],
        stops: [
          {
            sequence: 1,
            destinationName: 'Gudang A',
            address: 'Jl. Merdeka 1',
            latitude: -6.2,
            longitude: 106.8,
            contactPerson: 'Budi',
            contactPhone: '+628123456789',
          },
        ],
      });

      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('accepts optional notes on AssignDeliveryDto and FailStopDto', async () => {
      const assignDto = plainToInstance(AssignDeliveryDto, {
        driverId: '11111111-1111-4111-8111-111111111111',
        vehicleId: '22222222-2222-4222-8222-222222222222',
        notes: 'Prioritize morning slot',
      });
      const failStopDto = plainToInstance(FailStopDto, {
        reason: 'Closed',
        notes: 'Store closed until 13:00',
      });

      expect(await validate(assignDto)).toHaveLength(0);
      expect(await validate(failStopDto)).toHaveLength(0);
    });
  });

  describe('DeliveriesService', () => {
    it('stores customerName and notes in AuditLog.afterJson on createDelivery', async () => {
      const tx = {
        delivery: { create: jest.fn().mockResolvedValue({ id: 'del-1', deliveryCode: 'DEL-1' }) },
        deliveryItem: { createMany: jest.fn() },
        $executeRaw: jest.fn(),
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        delivery: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const service = new DeliveriesService(prisma as any);

      await service.createDelivery(
        {
          deliveryCode: 'DEL-1',
          customerName: 'PT Maju',
          notes: 'Handle carefully',
          items: [{ itemCode: 'I1', itemName: 'Item', quantity: 1, unit: 'PCS' }],
          stops: [{ sequence: 1, destinationName: 'Dest', address: 'Addr', latitude: -6.2, longitude: 106.8 }],
        },
        'user-1',
      );

      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'DELIVERY_CREATED',
          entityId: 'del-1',
          afterJson: { customerName: 'PT Maju', notes: 'Handle carefully' },
        }),
      });
    });

    it('includes notes in AuditLog.afterJson on assignDelivery when provided', async () => {
      const prisma = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', status: 'DRAFT', createdBy: 'owner-1' }),
          update: jest.fn().mockResolvedValue({ id: 'del-1', status: 'ASSIGNED' }),
        },
        driver: { findUnique: jest.fn().mockResolvedValue({ id: 'drv-1' }) },
        vehicle: { findUnique: jest.fn().mockResolvedValue({ id: 'veh-1' }) },
        auditLog: { create: jest.fn() },
      };
      const service = new DeliveriesService(prisma as any);

      await service.assignDelivery(
        'del-1',
        { driverId: 'drv-1', vehicleId: 'veh-1', notes: 'Use toll road' },
        { userId: 'owner-1', role: 'OWNER' },
      );

      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'DELIVERY_ASSIGNED',
          afterJson: { driverId: 'drv-1', vehicleId: 'veh-1', notes: 'Use toll road' },
        }),
      });
    });

    it('fails a non-terminal delivery atomically, logs DELIVERY_FAILED, and broadcasts status change', async () => {
      const emit = jest.fn();
      const gateway = { server: { to: jest.fn().mockReturnValue({ emit }) } };
      const tx = {
        delivery: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', status: 'FAILED' }),
        },
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', status: 'EN_ROUTE', createdBy: 'owner-1' }),
        },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const service = new DeliveriesService(prisma as any, gateway as any);

      const result = await service.failDelivery(
        'del-1',
        { reason: 'Vehicle breakdown' },
        { userId: 'owner-1', role: 'OWNER' },
      );

      expect(result.status).toBe('FAILED');
      expect(tx.delivery.updateMany).toHaveBeenCalledWith({
        where: { id: 'del-1', status: { notIn: ['COMPLETED', 'CANCELLED', 'FAILED'] } },
        data: expect.objectContaining({ status: 'FAILED' }),
      });
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorUserId: 'owner-1',
          action: 'DELIVERY_FAILED',
          entityType: 'DELIVERY',
          entityId: 'del-1',
          afterJson: { reason: 'Vehicle breakdown' },
        }),
      });
      expect(gateway.server.to).toHaveBeenCalledWith('delivery:del-1');
      expect(gateway.server.to).toHaveBeenCalledWith('fleet:monitoring');
      expect(emit).toHaveBeenCalledWith(
        'delivery.status_changed',
        expect.objectContaining({
          event: 'delivery.status_changed',
          payload: { deliveryId: 'del-1', status: 'FAILED' },
        }),
      );
    });

    it('rejects failDelivery when delivery is already terminal', async () => {
      const tx = {
        delivery: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      };
      const prisma = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', status: 'COMPLETED', createdBy: 'owner-1' }),
        },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const service = new DeliveriesService(prisma as any);

      await expect(
        service.failDelivery('del-1', { reason: 'Late override' }, { userId: 'owner-1', role: 'OWNER' }),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('DeliveryStopsService.failStop', () => {
    it('stores notes in DeliveryEvent.metadataJson', async () => {
      const stop = {
        id: 'stop-1',
        deliveryId: 'del-1',
        status: 'ARRIVED',
        delivery: { id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE' },
      };
      const prisma = {
        deliveryStop: {
          findUnique: jest.fn().mockResolvedValue(stop),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        deliveryEvent: { create: jest.fn() },
      };
      const deliveriesService = { completeDeliveryIfEligible: jest.fn() };
      const service = new DeliveryStopsService(prisma as any, deliveriesService as any);

      await service.failStop(
        'stop-1',
        { reason: 'Recipient absent', notes: 'Called 3 times' },
        'drv-1',
        'user-1',
      );

      expect(prisma.deliveryEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          eventType: 'STOP_FAILED',
          metadataJson: { reason: 'Recipient absent', notes: 'Called 3 times' },
        }),
      });
    });
  });
});
