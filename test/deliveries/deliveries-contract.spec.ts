import { ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateDeliveryDto } from '../../src/modules/deliveries/dto/create-delivery.dto';
import { AssignDeliveryDto } from '../../src/modules/deliveries/dto/assign-delivery.dto';
import { FailStopDto } from '../../src/modules/deliveries/dto/stop-status.dto';
import { DeliveriesService } from '../../src/modules/deliveries/services/deliveries.service';
import { DeliveryStopsService } from '../../src/modules/deliveries/services/delivery-stops.service';
import { PodService } from '../../src/modules/pod/services/pod.service';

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

    it('formats getDeliveries and getDeliveryById with totals, audit metadata, clientName fallback, and nested stop pod', async () => {
      const submittedAt = new Date('2026-12-05T08:00:00.000Z');
      const completedAt = new Date('2026-12-05T08:05:00.000Z');
      const rawDelivery = {
        id: 'del-1',
        deliveryCode: 'DEL-100',
        createdBy: 'owner-1',
        driverId: 'drv-1',
        items: [
          { id: 'i-1', quantity: 2, weightKg: '3.50' },
          { id: 'i-2', quantity: 3, weightKg: '1.20' },
        ],
        stops: [
          {
            id: 'stop-1',
            sequence: 1,
            destinationName: 'Toko Pertama',
            proofOfDelivery: {
              id: 'pod-1',
              receiverName: 'Siti',
              photoFileId: 'file-photo-1',
              signatureFileId: null,
              notes: 'Aman',
              createdAt: submittedAt,
              completedAt,
            },
          },
          {
            id: 'stop-2',
            sequence: 2,
            destinationName: 'Toko Kedua',
            proofOfDelivery: null,
          },
        ],
      };
      const rawDeliveryNoAudit = {
        id: 'del-2',
        deliveryCode: 'DEL-101',
        createdBy: 'owner-1',
        driverId: 'drv-1',
        items: [{ id: 'i-3', quantity: 4, weightKg: null }],
        stops: [{ id: 'stop-3', sequence: 1, destinationName: 'Gudang Fallback', proofOfDelivery: null }],
      };

      const prisma = {
        delivery: {
          findMany: jest.fn().mockResolvedValue([rawDelivery, rawDeliveryNoAudit]),
          findUnique: jest.fn().mockResolvedValue(rawDelivery),
        },
        auditLog: {
          findMany: jest.fn().mockResolvedValue([
            {
              entityId: 'del-1',
              afterJson: { customerName: 'PT Pelanggan', notes: 'Kirim pagi' },
            },
          ]),
          findFirst: jest.fn().mockResolvedValue({
            entityId: 'del-1',
            afterJson: { customerName: 'PT Pelanggan', notes: 'Kirim pagi' },
          }),
        },
      };
      const service = new DeliveriesService(prisma as any);

      const list = await service.getDeliveries({ userId: 'owner-1', role: 'OWNER' });
      expect(prisma.delivery.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            stops: { orderBy: { sequence: 'asc' }, include: { proofOfDelivery: true } },
          }),
        }),
      );
      expect(list[0]).toMatchObject({
        id: 'del-1',
        totalItems: 5,
        totalWeightKg: 10.6,
        customerName: 'PT Pelanggan',
        clientName: 'PT Pelanggan',
        notes: 'Kirim pagi',
      });
      expect(list[0].stops[0].pod).toEqual({
        podId: 'pod-1',
        receiverName: 'Siti',
        photoFileId: 'file-photo-1',
        signatureFileId: null,
        photoUrl: '/v1/files/file-photo-1/download',
        signatureUrl: null,
        notes: 'Aman',
        submittedAt,
        completedAt,
      });
      expect(list[0].stops[1].pod).toBeNull();

      expect(list[1]).toMatchObject({
        id: 'del-2',
        totalItems: 4,
        totalWeightKg: 0,
        customerName: null,
        clientName: 'Gudang Fallback',
        notes: null,
      });

      const detail = await service.getDeliveryById('del-1', { userId: 'owner-1', role: 'OWNER' });
      expect(detail.totalItems).toBe(5);
      expect(detail.totalWeightKg).toBe(10.6);
      expect(detail.customerName).toBe('PT Pelanggan');
      expect(detail.stops[0].pod?.photoUrl).toBe('/v1/files/file-photo-1/download');
    });

    it('attaches creator organizationId on createDelivery when available', async () => {
      const tx = {
        delivery: { create: jest.fn().mockResolvedValue({ id: 'del-org', deliveryCode: 'DEL-ORG' }) },
        deliveryItem: { createMany: jest.fn() },
        $executeRaw: jest.fn(),
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        delivery: { findUnique: jest.fn().mockResolvedValue(null) },
        user: { findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-123' }) },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const service = new DeliveriesService(prisma as any);

      await service.createDelivery(
        {
          deliveryCode: 'DEL-ORG',
          items: [{ itemCode: 'I1', itemName: 'Item', quantity: 1, unit: 'PCS' }],
          stops: [{ sequence: 1, destinationName: 'Dest', address: 'Addr', latitude: -6.2, longitude: 106.8 }],
        },
        'owner-org-1',
      );

      expect(tx.delivery.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          createdBy: 'owner-org-1',
          organizationId: 'org-123',
        }),
      });
    });

    it('sets driver operationalStatus to ON_DELIVERY on startDelivery unless EMERGENCY', async () => {
      const prisma = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'ACCEPTED' }),
          update: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE' }),
        },
        driver: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        auditLog: { create: jest.fn() },
      };
      const service = new DeliveriesService(prisma as any);

      await service.startDelivery('del-1', 'drv-1', 'user-drv-1');

      expect(prisma.driver.updateMany).toHaveBeenCalledWith({
        where: { id: 'drv-1', operationalStatus: { not: 'EMERGENCY' } },
        data: { operationalStatus: 'ON_DELIVERY' },
      });
    });

    it('reverts driver operationalStatus to AVAILABLE on terminal transitions only when no other EN_ROUTE delivery exists', async () => {
      const makeTx = (otherEnRoute: any) => ({
        deliveryStop: { findMany: jest.fn().mockResolvedValue([{ status: 'DELIVERED' }]) },
        delivery: {
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'COMPLETED' }),
          findFirst: jest.fn().mockResolvedValue(otherEnRoute),
        },
        driver: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        auditLog: { create: jest.fn() },
      });

      const txIdle = makeTx(null);
      const prismaIdle = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE', createdBy: 'owner-1' }),
        },
        $transaction: jest.fn((cb: any) => cb(txIdle)),
      };
      const serviceIdle = new DeliveriesService(prismaIdle as any);
      await serviceIdle.completeDelivery('del-1', { userId: 'owner-1', role: 'OWNER' });
      expect(txIdle.driver.updateMany).toHaveBeenCalledWith({
        where: { id: 'drv-1', operationalStatus: 'ON_DELIVERY' },
        data: { operationalStatus: 'AVAILABLE' },
      });

      const txBusy = makeTx({ id: 'del-2' });
      const prismaBusy = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE', createdBy: 'owner-1' }),
        },
        $transaction: jest.fn((cb: any) => cb(txBusy)),
      };
      const serviceBusy = new DeliveriesService(prismaBusy as any);
      await serviceBusy.cancelDelivery('del-1', { reason: 'Cancel one' }, { userId: 'owner-1', role: 'OWNER' });
      expect(txBusy.driver.updateMany).not.toHaveBeenCalled();

      const txAuto = makeTx(null);
      const prismaAuto = {
        $transaction: jest.fn((cb: any) => cb(txAuto)),
      };
      const serviceAuto = new DeliveriesService(prismaAuto as any);
      await serviceAuto.completeDeliveryIfEligible('del-1', { userId: 'user-1', role: 'DRIVER', driverId: 'drv-1' });
      expect(txAuto.driver.updateMany).toHaveBeenCalledWith({
        where: { id: 'drv-1', operationalStatus: 'ON_DELIVERY' },
        data: { operationalStatus: 'AVAILABLE' },
      });

      const txFail = makeTx(null);
      const prismaFail = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE', createdBy: 'owner-1' }),
        },
        $transaction: jest.fn((cb: any) => cb(txFail)),
      };
      const serviceFail = new DeliveriesService(prismaFail as any);
      await serviceFail.failDelivery('del-1', { reason: 'Failed' }, { userId: 'owner-1', role: 'OWNER' });
      expect(txFail.driver.updateMany).toHaveBeenCalledWith({
        where: { id: 'drv-1', operationalStatus: 'ON_DELIVERY' },
        data: { operationalStatus: 'AVAILABLE' },
      });
    });

    it('does not overwrite EMERGENCY status on startDelivery when using findUnique/update fallback', async () => {
      const prisma = {
        delivery: {
          findUnique: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'ACCEPTED' }),
          update: jest.fn().mockResolvedValue({ id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE' }),
        },
        driver: {
          findUnique: jest.fn().mockResolvedValue({ id: 'drv-1', operationalStatus: 'EMERGENCY' }),
          update: jest.fn(),
        },
        auditLog: { create: jest.fn() },
      };
      const service = new DeliveriesService(prisma as any);

      await service.startDelivery('del-1', 'drv-1', 'user-drv-1');

      expect(prisma.driver.update).not.toHaveBeenCalled();
    });
  });

  describe('DeliveryStopsService.departToStop', () => {
    it('sets driver operationalStatus to ON_DELIVERY when AVAILABLE without overwriting EMERGENCY', async () => {
      const stop = {
        id: 'stop-1',
        deliveryId: 'del-1',
        status: 'PENDING',
        delivery: { id: 'del-1', driverId: 'drv-1', status: 'EN_ROUTE' },
      };
      const prisma = {
        deliveryStop: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce(stop)
            .mockResolvedValueOnce({ ...stop, status: 'EN_ROUTE' }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        driver: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      };
      const service = new DeliveryStopsService(prisma as any, { completeDeliveryIfEligible: jest.fn() } as any);

      await service.departToStop('stop-1', 'drv-1', 'user-1');

      expect(prisma.driver.updateMany).toHaveBeenCalledWith({
        where: { id: 'drv-1', operationalStatus: 'AVAILABLE' },
        data: { operationalStatus: 'ON_DELIVERY' },
      });
    });
  });

  describe('PodService.getPodForDelivery', () => {
    it('includes photoUrl and signatureUrl on returned POD items', async () => {
      const prisma = {
        proofOfDelivery: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'pod-1',
              deliveryStopId: 'stop-1',
              receiverName: 'Budi',
              photoFileId: 'photo-1',
              signatureFileId: 'sig-1',
              notes: 'OK',
              completedAt: new Date('2026-12-05T09:00:00.000Z'),
              deliveryStop: { sequence: 1, destinationName: 'Gudang A' },
            },
            {
              id: 'pod-2',
              deliveryStopId: 'stop-2',
              receiverName: 'Ani',
              photoFileId: null,
              signatureFileId: null,
              notes: null,
              completedAt: new Date('2026-12-05T09:10:00.000Z'),
              deliveryStop: { sequence: 2, destinationName: 'Gudang B' },
            },
          ]),
        },
      };
      const service = new PodService(
        prisma as any,
        {} as any,
        {} as any,
        { getDeliveryById: jest.fn().mockResolvedValue({ id: 'del-1' }) } as any,
      );

      const res = await service.getPodForDelivery('del-1', { userId: 'owner-1', role: 'OWNER' });
      expect(res.pods[0]).toMatchObject({
        photoUrl: '/v1/files/photo-1/download',
        signatureUrl: '/v1/files/sig-1/download',
      });
      expect(res.pods[1]).toMatchObject({
        photoUrl: null,
        signatureUrl: null,
      });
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
