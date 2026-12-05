import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CreateVehicleDto,
  UpdateVehicleDto,
  AssignVehicleDto,
} from '../../src/modules/fleet/dto/vehicle.dto';
import { FleetService } from '../../src/modules/fleet/fleet.service';

describe('Fleet Vehicle Management', () => {
  describe('DTO validation', () => {
    it('accepts vehicleType and status aliases on CreateVehicleDto and UpdateVehicleDto', async () => {
      const createDto = plainToInstance(CreateVehicleDto, {
        plateNumber: 'B 1234 XYZ',
        vehicleType: 'BOX_CDE',
        capacityWeightKg: 2500,
        capacityVolumeM3: 12.5,
        status: 'AVAILABLE',
        notes: 'Cold chain ready',
      });
      const updateDto = plainToInstance(UpdateVehicleDto, {
        vehicleType: 'WINGBOX_CDD',
        status: 'DECOMMISSIONED',
      });
      const unassignDto = plainToInstance(AssignVehicleDto, { driverId: '' });

      expect(await validate(createDto)).toHaveLength(0);
      expect(await validate(updateDto)).toHaveLength(0);
      expect(await validate(unassignDto)).toHaveLength(0);
      expect(unassignDto.driverId).toBeNull();
    });
  });

  describe('FleetService vehicle operations', () => {
    it('lists vehicles with mapped status, rawStatus, and assignedDriver', async () => {
      const prisma = {
        vehicle: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'v-1',
              plateNumber: 'B 1001 AA',
              vehicleType: 'VAN',
              capacityWeightKg: '1000.00',
              capacityVolumeM3: '8.50',
              status: 'ACTIVE',
              notes: null,
              assignments: [
                {
                  driverId: 'drv-1',
                  driver: { id: 'drv-1', displayName: 'Budi', employeeCode: 'EMP-1', phone: '+6281' },
                },
              ],
            },
            {
              id: 'v-2',
              plateNumber: 'B 1002 BB',
              vehicleType: 'MOTORCYCLE',
              capacityWeightKg: '100.00',
              capacityVolumeM3: null,
              status: 'ACTIVE',
              notes: 'Spare',
              assignments: [],
            },
            {
              id: 'v-3',
              plateNumber: 'B 1003 CC',
              vehicleType: 'TRUCK_SMALL',
              capacityWeightKg: '2000.00',
              capacityVolumeM3: null,
              status: 'INACTIVE',
              notes: null,
              assignments: [],
            },
            {
              id: 'v-4',
              plateNumber: 'B 1004 DD',
              vehicleType: 'TRUCK_LARGE',
              capacityWeightKg: '5000.00',
              capacityVolumeM3: null,
              status: 'MAINTENANCE',
              notes: 'Brake service',
              assignments: [],
            },
          ]),
        },
      };
      const service = new FleetService(prisma as any, {} as any);

      const res = await service.listVehicles();
      expect(res.vehicles).toEqual([
        expect.objectContaining({
          id: 'v-1',
          status: 'IN_USE',
          rawStatus: 'ACTIVE',
          capacityWeightKg: 1000,
          capacityVolumeM3: 8.5,
          assignedDriverId: 'drv-1',
          assignedDriver: expect.objectContaining({ id: 'drv-1', displayName: 'Budi' }),
        }),
        expect.objectContaining({ id: 'v-2', status: 'AVAILABLE', rawStatus: 'ACTIVE', assignedDriverId: null }),
        expect.objectContaining({ id: 'v-3', status: 'DECOMMISSIONED', rawStatus: 'INACTIVE' }),
        expect.objectContaining({ id: 'v-4', status: 'MAINTENANCE', rawStatus: 'MAINTENANCE' }),
      ]);
    });

    it('creates vehicle with alias mapping and assigns driver when assignedDriverId is provided', async () => {
      const tx = {
        vehicle: {
          create: jest.fn().mockResolvedValue({ id: 'v-1' }),
          findUnique: jest.fn().mockResolvedValue({
            id: 'v-1',
            plateNumber: 'B 9999 ZZ',
            vehicleType: 'TRUCK_SMALL',
            capacityWeightKg: 1500,
            capacityVolumeM3: null,
            status: 'ACTIVE',
            notes: null,
            assignments: [{ driverId: 'drv-1', driver: { id: 'drv-1', displayName: 'Driver 1' } }],
          }),
        },
        vehicleAssignment: {
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn(),
        },
        driver: {
          findUnique: jest.fn().mockResolvedValue({ id: 'drv-1' }),
          update: jest.fn(),
        },
      };
      const prisma = {
        vehicle: { findUnique: jest.fn().mockResolvedValue(null) },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const service = new FleetService(prisma as any, {} as any);

      const created = await service.createVehicle({
        plateNumber: 'B 9999 ZZ',
        vehicleType: 'PICKUP',
        capacityWeightKg: 1500,
        status: 'AVAILABLE',
        assignedDriverId: 'drv-1',
      });

      expect(tx.vehicle.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          plateNumber: 'B 9999 ZZ',
          vehicleType: 'TRUCK_SMALL',
          status: 'ACTIVE',
        }),
      });
      expect(tx.vehicleAssignment.create).toHaveBeenCalledWith({
        data: { driverId: 'drv-1', vehicleId: 'v-1', status: 'ACTIVE' },
      });
      expect(tx.driver.update).toHaveBeenCalledWith({
        where: { id: 'drv-1' },
        data: { activeVehicleId: 'v-1' },
      });
      expect(created.status).toBe('IN_USE');
    });

    it('revokes previous active assignments and assigns new driver on assignVehicle', async () => {
      const tx = {
        vehicle: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({ id: 'v-1', status: 'ACTIVE' })
            .mockResolvedValueOnce({
              id: 'v-1',
              plateNumber: 'B 1',
              vehicleType: 'VAN',
              capacityWeightKg: 1000,
              capacityVolumeM3: null,
              status: 'ACTIVE',
              notes: null,
              assignments: [{ driverId: 'drv-2', driver: { id: 'drv-2', displayName: 'D2' } }],
            }),
        },
        driver: {
          findUnique: jest.fn().mockResolvedValue({ id: 'drv-2' }),
          updateMany: jest.fn(),
          update: jest.fn(),
        },
        vehicleAssignment: {
          findMany: jest.fn().mockResolvedValue([{ id: 'asg-old', driverId: 'drv-1', vehicleId: 'v-1' }]),
          updateMany: jest.fn(),
          create: jest.fn(),
        },
      };
      const prisma = { $transaction: jest.fn((cb: any) => cb(tx)) };
      const service = new FleetService(prisma as any, {} as any);

      const res = await service.assignVehicle('v-1', { driverId: 'drv-2' });

      expect(tx.vehicleAssignment.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['asg-old'] }, status: 'ACTIVE' },
        data: expect.objectContaining({ status: 'REVOKED' }),
      });
      expect(tx.driver.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['drv-1'] }, activeVehicleId: 'v-1' },
        data: { activeVehicleId: null },
      });
      expect(tx.vehicleAssignment.create).toHaveBeenCalledWith({
        data: { driverId: 'drv-2', vehicleId: 'v-1', status: 'ACTIVE' },
      });
      expect(res.assignedDriverId).toBe('drv-2');
    });

    it('unassigns active driver when assignVehicle receives null driverId', async () => {
      const tx = {
        vehicle: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({ id: 'v-1', status: 'ACTIVE' })
            .mockResolvedValueOnce({
              id: 'v-1',
              plateNumber: 'B 1',
              vehicleType: 'VAN',
              capacityWeightKg: 1000,
              capacityVolumeM3: null,
              status: 'ACTIVE',
              notes: null,
              assignments: [],
            }),
        },
        driver: { updateMany: jest.fn() },
        vehicleAssignment: {
          findMany: jest.fn().mockResolvedValue([{ id: 'asg-1', driverId: 'drv-1', vehicleId: 'v-1' }]),
          updateMany: jest.fn(),
        },
      };
      const prisma = { $transaction: jest.fn((cb: any) => cb(tx)) };
      const service = new FleetService(prisma as any, {} as any);

      const res = await service.assignVehicle('v-1', { driverId: null });

      expect(tx.vehicleAssignment.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['asg-1'] }, status: 'ACTIVE' },
        data: expect.objectContaining({ status: 'REVOKED' }),
      });
      expect(tx.driver.updateMany).toHaveBeenCalledWith({
        where: { id: { in: ['drv-1'] }, activeVehicleId: 'v-1' },
        data: { activeVehicleId: null },
      });
      expect(res.status).toBe('AVAILABLE');
      expect(res.assignedDriverId).toBeNull();
    });

    it('preserves null capacityVolumeM3 on CreateVehicleDto and rejects non-numeric capacityWeightKg', async () => {
      const dto = plainToInstance(CreateVehicleDto, {
        plateNumber: 'B 1234 AA',
        vehicleType: 'MOTOR',
        capacityWeightKg: 100,
        capacityVolumeM3: null,
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.capacityVolumeM3).toBeNull();

      const badDto = plainToInstance(CreateVehicleDto, {
        plateNumber: 'B 1234 AA',
        vehicleType: 'MOTOR',
        capacityWeightKg: true,
      });
      expect((await validate(badDto)).length).toBeGreaterThan(0);

      const badUpdateDto = plainToInstance(UpdateVehicleDto, {
        capacityWeightKg: null,
      });
      expect((await validate(badUpdateDto)).length).toBeGreaterThan(0);
    });

    it('updates vehicle with alias mapping and revokes assignments when decommissioned', async () => {
      const tx = {
        vehicle: {
          findUnique: jest
            .fn()
            .mockResolvedValueOnce({ id: 'v-1', plateNumber: 'B 1', status: 'ACTIVE' })
            .mockResolvedValueOnce({
              id: 'v-1',
              plateNumber: 'B 1',
              vehicleType: 'TRUCK_LARGE',
              capacityWeightKg: 5000,
              capacityVolumeM3: null,
              status: 'INACTIVE',
              notes: 'Retired',
              assignments: [],
            }),
          update: jest.fn(),
        },
        vehicleAssignment: {
          findMany: jest.fn().mockResolvedValue([{ id: 'asg-1', driverId: 'drv-1' }]),
          updateMany: jest.fn(),
        },
        driver: { updateMany: jest.fn() },
      };
      const prisma = { $transaction: jest.fn((cb: any) => cb(tx)) };
      const service = new FleetService(prisma as any, {} as any);

      const res = await service.updateVehicle('v-1', {
        vehicleType: 'WINGBOX_CDD',
        status: 'DECOMMISSIONED',
        notes: 'Retired',
      });

      expect(tx.vehicle.update).toHaveBeenCalledWith({
        where: { id: 'v-1' },
        data: { vehicleType: 'TRUCK_LARGE', status: 'INACTIVE', notes: 'Retired' },
      });
      expect(tx.vehicleAssignment.updateMany).toHaveBeenCalled();
      expect(res.status).toBe('DECOMMISSIONED');
    });

    it('decommissions vehicle and revokes active assignments on deleteVehicle', async () => {
      const tx = {
        vehicle: {
          findUnique: jest.fn().mockResolvedValue({ id: 'v-1', status: 'ACTIVE' }),
          update: jest.fn().mockResolvedValue({
            id: 'v-1',
            plateNumber: 'B 1',
            vehicleType: 'VAN',
            capacityWeightKg: 1000,
            capacityVolumeM3: null,
            status: 'INACTIVE',
            notes: null,
            assignments: [],
          }),
        },
        vehicleAssignment: {
          findMany: jest.fn().mockResolvedValue([{ id: 'asg-1', driverId: 'drv-1', vehicleId: 'v-1' }]),
          updateMany: jest.fn(),
        },
        driver: { updateMany: jest.fn() },
      };
      const prisma = { $transaction: jest.fn((cb: any) => cb(tx)) };
      const service = new FleetService(prisma as any, {} as any);

      const res = await service.deleteVehicle('v-1');

      expect(tx.vehicle.update).toHaveBeenCalledWith({
        where: { id: 'v-1' },
        data: { status: 'INACTIVE' },
        include: expect.any(Object),
      });
      expect(tx.vehicleAssignment.updateMany).toHaveBeenCalled();
      expect(res.status).toBe('DECOMMISSIONED');
      expect(res.rawStatus).toBe('INACTIVE');
    });

    it('includes vehicleCapacityKg and capacityWeightKg in getAllActiveDriverLocations', async () => {
      const prisma = {
        driver: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'drv-1',
              displayName: 'Driver 1',
              employeeCode: 'EMP-1',
              operationalStatus: 'AVAILABLE',
              activeVehicleId: 'veh-1',
              assignments: [
                {
                  vehicleId: 'veh-1',
                  vehicle: {
                    id: 'veh-1',
                    plateNumber: 'B 1111 AA',
                    capacityWeightKg: '2500.00',
                  },
                },
              ],
              deliveries: [],
            },
            {
              id: 'drv-2',
              displayName: 'Driver 2',
              employeeCode: 'EMP-2',
              operationalStatus: 'AVAILABLE',
              activeVehicleId: null,
              assignments: [],
              deliveries: [],
            },
          ]),
        },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };
      const trackingCache = { getLatestLocation: jest.fn().mockResolvedValue(null) };
      const service = new FleetService(prisma as any, trackingCache as any);

      const res = await service.getAllActiveDriverLocations('owner-1', 'OWNER', null);
      expect(res.drivers[0]).toMatchObject({
        driverId: 'drv-1',
        plateNumber: 'B 1111 AA',
        vehicleCapacityKg: 2500,
        capacityWeightKg: 2500,
      });
      expect(res.drivers[1]).toMatchObject({
        driverId: 'drv-2',
        plateNumber: null,
        vehicleCapacityKg: null,
        capacityWeightKg: null,
      });
    });
  });
});
