import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { VehicleStatus, VehicleType } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { TrackingCacheService } from '../tracking/services/tracking-cache.service';
import { LocationHistoryQueryDto } from './dto/location-history-query.dto';
import {
  CreateVehicleDto,
  UpdateVehicleDto,
  AssignVehicleDto,
} from './dto/vehicle.dto';

export interface FleetDriverLocationItem {
  driverId: string;
  driverName: string;
  employeeCode: string;
  operationalStatus: string;
  activeVehicleId: string | null;
  plateNumber: string | null;
  vehicleCapacityKg: number | null;
  capacityWeightKg: number | null;
  currentDeliveryId: string | null;
  location: {
    latitude: number;
    longitude: number;
    accuracyM: number;
    speedMps: number | null;
    headingDeg: number | null;
    recordedAt: string;
    receivedAt: string;
  } | null;
}

@Injectable()
export class FleetService {
  private readonly logger = new Logger(FleetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly trackingCacheService: TrackingCacheService,
  ) {}

  /**
   * GET /v1/fleet/locations
   * Active Drivers definition: operationalStatus != 'OFFLINE' (AVAILABLE, ON_DELIVERY, EMERGENCY)
   * Redis-first query with DB fallback if cache miss occurs.
   */
  async getAllActiveDriverLocations(
    actorUserId: string,
    actorRole: string,
    actorOrgId: string | null = null,
  ): Promise<{ drivers: FleetDriverLocationItem[]; count: number }> {
    // 1. Role Enforcement (Only OWNER, ADMIN, SUPER_ADMIN permitted)
    if (actorRole === 'DRIVER') {
      throw new ForbiddenException({
        code: 'FLEET_ACCESS_DENIED',
        message: 'Drivers are not authorized to access fleet live location monitoring',
      });
    }

    // 2. Fetch Active Drivers from PostgreSQL scoped by organization
    const whereClause: any = {
      user: { status: 'ACTIVE' },
      operationalStatus: { in: ['AVAILABLE', 'ON_DELIVERY', 'EMERGENCY'] },
    };

    if (actorRole !== 'SUPER_ADMIN' && actorOrgId) {
      whereClause.organizationId = actorOrgId;
    }

    const activeDrivers = await this.prisma.driver.findMany({
      where: whereClause,
      include: {
        user: { select: { id: true, username: true } },
        assignments: {
          where: { status: 'ACTIVE' },
          include: { vehicle: true },
          take: 1,
        },
        deliveries: {
          where: { status: { in: ['ASSIGNED', 'ACCEPTED', 'EN_ROUTE'] } },
          select: { id: true },
          take: 1,
        },
      },
    });

    const driverItems: FleetDriverLocationItem[] = [];

    for (const drv of activeDrivers) {
      const activeAssignment = drv.assignments?.[0];
      const activeDelivery = drv.deliveries?.[0];
      let vehicle: any = activeAssignment?.vehicle || null;
      if (!vehicle && drv.activeVehicleId && this.prisma.vehicle?.findUnique) {
        vehicle = await this.prisma.vehicle.findUnique({
          where: { id: drv.activeVehicleId },
        });
      }
      const capacityWeightKg =
        vehicle?.capacityWeightKg !== null && vehicle?.capacityWeightKg !== undefined
          ? Number(vehicle.capacityWeightKg)
          : null;

      // Redis-first query
      let locData = await this.trackingCacheService.getLatestLocation(drv.id);

      // DB Fallback if Redis cache miss
      if (!locData) {
        const dbPoints = await this.prisma.$queryRaw<any[]>`
          SELECT latitude, longitude, accuracy_m, speed_mps, heading_deg, recorded_at, received_at
          FROM location_points
          WHERE driver_id = ${drv.id}::uuid AND validation_status = 'VALID'
          ORDER BY recorded_at DESC
          LIMIT 1
        `;

        if (dbPoints && dbPoints.length > 0) {
          const pt = dbPoints[0];
          locData = {
            driverId: drv.id,
            deliveryId: activeDelivery?.id || null,
            latitude: Number(pt.latitude),
            longitude: Number(pt.longitude),
            accuracyM: Number(pt.accuracy_m),
            speedMps: pt.speed_mps !== null ? Number(pt.speed_mps) : null,
            headingDeg: pt.heading_deg !== null ? Number(pt.heading_deg) : null,
            recordedAt: new Date(pt.recorded_at).toISOString(),
            receivedAt: new Date(pt.received_at).toISOString(),
          };
        }
      }

      driverItems.push({
        driverId: drv.id,
        driverName: drv.displayName,
        employeeCode: drv.employeeCode,
        operationalStatus: drv.operationalStatus,
        activeVehicleId: drv.activeVehicleId || activeAssignment?.vehicleId || null,
        plateNumber: vehicle?.plateNumber || null,
        vehicleCapacityKg: capacityWeightKg,
        capacityWeightKg,
        currentDeliveryId: activeDelivery?.id || locData?.deliveryId || null,
        location: locData
          ? {
              latitude: locData.latitude,
              longitude: locData.longitude,
              accuracyM: locData.accuracyM,
              speedMps: locData.speedMps !== undefined ? locData.speedMps : null,
              headingDeg: locData.headingDeg !== undefined ? locData.headingDeg : null,
              recordedAt: locData.recordedAt,
              receivedAt: locData.receivedAt,
            }
          : null,
      });
    }

    return {
      drivers: driverItems,
      count: driverItems.length,
    };
  }

  /**
   * GET /v1/drivers/:id/location-history
   * Unified Reconciled Policy:
   * DRIVER: ONLY IF targetDriverId === req.user.driverId (own history)
   * OWNER: Company/operational scope
   * ADMIN/SUPER_ADMIN: Full access
   */
  async getDriverLocationHistory(
    targetDriverId: string,
    query: LocationHistoryQueryDto,
    actorUserId: string,
    actorRole: string,
    actorDriverId: string | null,
  ) {
    // 1. Verify Target Driver Exists
    const targetDriver = await this.prisma.driver.findUnique({
      where: { id: targetDriverId },
      include: { user: true },
    });

    if (!targetDriver) {
      throw new NotFoundException({
        code: 'DRIVER_NOT_FOUND',
        message: `Driver with ID ${targetDriverId} does not exist`,
      });
    }

    // 2. Anti-IDOR Authorization Check
    if (actorRole === 'DRIVER') {
      if (!actorDriverId || actorDriverId !== targetDriverId) {
        this.logger.warn(
          `Anti-IDOR rejection: Driver ${actorDriverId || actorUserId} attempted to access location history of driver ${targetDriverId}`,
        );
        throw new ForbiddenException({
          code: 'RESOURCE_FORBIDDEN',
          message: 'Drivers are only authorized to view their own location history',
        });
      }
    }

    // 3. Date Range Validation (from <= to)
    const fromDate = new Date(query.from);
    const toDate = query.to ? new Date(query.to) : new Date();

    if (isNaN(fromDate.getTime())) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'Query parameter "from" must be a valid ISO-8601 timestamp',
      });
    }

    if (isNaN(toDate.getTime())) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'Query parameter "to" must be a valid ISO-8601 timestamp',
      });
    }

    if (fromDate > toDate) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: '"from" timestamp cannot be greater than "to" timestamp',
      });
    }

    const limit = query.limit || 100;
    const offset = query.offset || 0;

    // 4. Query Partitioned location_points Table with Date Range Pruning via Prisma Raw
    const points = await this.prisma.$queryRaw<any[]>`
      SELECT id, delivery_id, latitude, longitude, accuracy_m, speed_mps, heading_deg,
             recorded_at, received_at, validation_status
      FROM location_points
      WHERE driver_id = ${targetDriverId}::uuid
        AND recorded_at >= ${fromDate}
        AND recorded_at <= ${toDate}
        AND validation_status = 'VALID'
      ORDER BY recorded_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const countRes = await this.prisma.$queryRaw<any[]>`
      SELECT COUNT(*)::int AS total
      FROM location_points
      WHERE driver_id = ${targetDriverId}::uuid
        AND recorded_at >= ${fromDate}
        AND recorded_at <= ${toDate}
        AND validation_status = 'VALID'
    `;

    const totalCount = countRes && countRes[0] ? Number(countRes[0].total) : 0;

    const formattedPoints = points.map((pt) => ({
      id: pt.id,
      deliveryId: pt.delivery_id || null,
      latitude: Number(pt.latitude),
      longitude: Number(pt.longitude),
      accuracyM: Number(pt.accuracy_m),
      speedMps: pt.speed_mps !== null ? Number(pt.speed_mps) : null,
      headingDeg: pt.heading_deg !== null ? Number(pt.heading_deg) : null,
      recordedAt: new Date(pt.recorded_at).toISOString(),
      receivedAt: new Date(pt.received_at).toISOString(),
      validationStatus: pt.validation_status,
    }));

    return {
      driverId: targetDriverId,
      points: formattedPoints,
      pagination: {
        limit,
        offset,
        total: totalCount,
      },
    };
  }

  async listVehicles() {
    const vehicles = await this.prisma.vehicle.findMany({
      include: {
        assignments: {
          where: { status: 'ACTIVE' },
          include: {
            driver: {
              select: {
                id: true,
                displayName: true,
                employeeCode: true,
                phone: true,
              },
            },
          },
          take: 1,
        },
      },
      orderBy: { plateNumber: 'asc' },
    });

    return {
      vehicles: vehicles.map((v) => this.formatVehicle(v)),
    };
  }

  async createVehicle(dto: CreateVehicleDto) {
    const existing = await this.prisma.vehicle.findUnique({
      where: { plateNumber: dto.plateNumber },
    });

    if (existing) {
      throw new ConflictException({
        code: 'DUPLICATE_PLATE_NUMBER',
        message: `Vehicle with plate number ${dto.plateNumber} already exists`,
      });
    }

    const vehicleType = this.mapVehicleType(dto.vehicleType);
    const status = this.mapVehicleStatusInput(dto.status);

    const created = await this.prisma.$transaction(async (tx: any) => {
      const vehicle = await tx.vehicle.create({
        data: {
          plateNumber: dto.plateNumber,
          vehicleType,
          capacityWeightKg: dto.capacityWeightKg,
          capacityVolumeM3: dto.capacityVolumeM3 ?? null,
          status,
          notes: dto.notes ?? null,
        },
      });

      if (dto.assignedDriverId) {
        await this.syncVehicleDriverAssignment(tx, vehicle.id, status, dto.assignedDriverId);
      }

      return tx.vehicle.findUnique({
        where: { id: vehicle.id },
        include: this.vehicleInclude(),
      });
    });

    return this.formatVehicle(created);
  }

  async updateVehicle(id: string, dto: UpdateVehicleDto) {
    const updated = await this.prisma.$transaction(async (tx: any) => {
      const existing = await tx.vehicle.findUnique({
        where: { id },
      });

      if (!existing) {
        throw new NotFoundException({
          code: 'VEHICLE_NOT_FOUND',
          message: `Vehicle with ID ${id} not found`,
        });
      }

      if (dto.plateNumber && dto.plateNumber !== existing.plateNumber) {
        const duplicate = await tx.vehicle.findUnique({
          where: { plateNumber: dto.plateNumber },
        });
        if (duplicate) {
          throw new ConflictException({
            code: 'DUPLICATE_PLATE_NUMBER',
            message: `Vehicle with plate number ${dto.plateNumber} already exists`,
          });
        }
      }

      const data: any = {};
      if (dto.plateNumber !== undefined) data.plateNumber = dto.plateNumber;
      if (dto.vehicleType !== undefined) data.vehicleType = this.mapVehicleType(dto.vehicleType);
      if (dto.capacityWeightKg !== undefined) data.capacityWeightKg = dto.capacityWeightKg;
      if (dto.capacityVolumeM3 !== undefined) data.capacityVolumeM3 = dto.capacityVolumeM3;
      if (dto.status !== undefined) data.status = this.mapVehicleStatusInput(dto.status);
      if (dto.notes !== undefined) data.notes = dto.notes;

      await tx.vehicle.update({
        where: { id },
        data,
      });

      if (data.status === 'INACTIVE') {
        await this.revokeVehicleActiveAssignments(tx, id);
      } else if (dto.assignedDriverId !== undefined) {
        await this.syncVehicleDriverAssignment(tx, id, data.status ?? existing.status, dto.assignedDriverId);
      }

      return tx.vehicle.findUnique({
        where: { id },
        include: this.vehicleInclude(),
      });
    });

    return this.formatVehicle(updated);
  }

  async assignVehicle(id: string, dto: AssignVehicleDto) {
    const updated = await this.prisma.$transaction(async (tx: any) => {
      const vehicle = await tx.vehicle.findUnique({ where: { id } });
      if (!vehicle) {
        throw new NotFoundException({
          code: 'VEHICLE_NOT_FOUND',
          message: `Vehicle with ID ${id} not found`,
        });
      }

      await this.syncVehicleDriverAssignment(tx, id, vehicle.status, dto.driverId ?? null);

      return tx.vehicle.findUnique({
        where: { id },
        include: this.vehicleInclude(),
      });
    });

    return this.formatVehicle(updated);
  }

  private async syncVehicleDriverAssignment(
    tx: any,
    vehicleId: string,
    vehicleStatus: VehicleStatus,
    driverId: string | null,
  ) {
    if (driverId) {
      if (vehicleStatus === 'INACTIVE') {
        throw new ConflictException({
          code: 'VEHICLE_INACTIVE',
          message: 'Cannot assign a decommissioned vehicle',
        });
      }

      const driver = await tx.driver.findUnique({ where: { id: driverId } });
      if (!driver) {
        throw new NotFoundException({
          code: 'DRIVER_NOT_FOUND',
          message: 'Driver not found',
        });
      }

      await this.revokeVehicleActiveAssignments(tx, vehicleId);
      await this.revokeDriverActiveAssignments(tx, driverId);

      await tx.vehicleAssignment.create({
        data: {
          driverId,
          vehicleId,
          status: 'ACTIVE',
        },
      });

      await tx.driver.update({
        where: { id: driverId },
        data: { activeVehicleId: vehicleId },
      });
    } else {
      await this.revokeVehicleActiveAssignments(tx, vehicleId);
    }
  }

  async deleteVehicle(id: string) {
    const updated = await this.prisma.$transaction(async (tx: any) => {
      const vehicle = await tx.vehicle.findUnique({ where: { id } });
      if (!vehicle) {
        throw new NotFoundException({
          code: 'VEHICLE_NOT_FOUND',
          message: `Vehicle with ID ${id} not found`,
        });
      }

      await this.revokeVehicleActiveAssignments(tx, id);

      return tx.vehicle.update({
        where: { id },
        data: { status: 'INACTIVE' },
        include: this.vehicleInclude(),
      });
    });

    return this.formatVehicle(updated);
  }

  private vehicleInclude() {
    return {
      assignments: {
        where: { status: 'ACTIVE' as const },
        include: {
          driver: {
            select: {
              id: true,
              displayName: true,
              employeeCode: true,
              phone: true,
            },
          },
        },
        take: 1,
      },
    };
  }

  private async revokeVehicleActiveAssignments(tx: any, vehicleId: string) {
    const activeAssignments = await tx.vehicleAssignment.findMany({
      where: { vehicleId, status: 'ACTIVE' },
      select: { id: true, driverId: true },
    });

    if (activeAssignments.length === 0) {
      return;
    }

    await tx.vehicleAssignment.updateMany({
      where: { id: { in: activeAssignments.map((a: any) => a.id) }, status: 'ACTIVE' },
      data: { status: 'REVOKED', endedAt: new Date() },
    });

    await tx.driver.updateMany({
      where: {
        id: { in: activeAssignments.map((a: any) => a.driverId) },
        activeVehicleId: vehicleId,
      },
      data: { activeVehicleId: null },
    });
  }

  private async revokeDriverActiveAssignments(tx: any, driverId: string) {
    const activeAssignments = await tx.vehicleAssignment.findMany({
      where: { driverId, status: 'ACTIVE' },
      select: { id: true },
    });

    if (activeAssignments.length === 0) {
      return;
    }

    await tx.vehicleAssignment.updateMany({
      where: { id: { in: activeAssignments.map((a: any) => a.id) }, status: 'ACTIVE' },
      data: { status: 'REVOKED', endedAt: new Date() },
    });
  }

  private mapVehicleType(type: string): VehicleType {
    switch (type) {
      case 'MOTOR':
        return 'MOTORCYCLE';
      case 'PICKUP':
      case 'BOX_CDE':
        return 'TRUCK_SMALL';
      case 'WINGBOX_CDD':
        return 'TRUCK_LARGE';
      default:
        return type as VehicleType;
    }
  }

  private mapVehicleStatusInput(status?: string): VehicleStatus {
    switch (status) {
      case 'MAINTENANCE':
        return 'MAINTENANCE';
      case 'DECOMMISSIONED':
      case 'INACTIVE':
        return 'INACTIVE';
      case 'AVAILABLE':
      case 'IN_USE':
      case 'ACTIVE':
      default:
        return 'ACTIVE';
    }
  }

  private formatVehicle(vehicle: any) {
    const activeAssignment = vehicle.assignments?.[0] || null;
    let status: 'AVAILABLE' | 'IN_USE' | 'MAINTENANCE' | 'DECOMMISSIONED';

    if (vehicle.status === 'INACTIVE') {
      status = 'DECOMMISSIONED';
    } else if (vehicle.status === 'MAINTENANCE') {
      status = 'MAINTENANCE';
    } else if (activeAssignment) {
      status = 'IN_USE';
    } else {
      status = 'AVAILABLE';
    }

    return {
      id: vehicle.id,
      plateNumber: vehicle.plateNumber,
      vehicleType: vehicle.vehicleType,
      capacityWeightKg: Number(vehicle.capacityWeightKg),
      capacityVolumeM3:
        vehicle.capacityVolumeM3 !== null && vehicle.capacityVolumeM3 !== undefined
          ? Number(vehicle.capacityVolumeM3)
          : null,
      status,
      rawStatus: vehicle.status,
      assignedDriverId: activeAssignment?.driverId || null,
      assignedDriver: activeAssignment?.driver || null,
      notes: vehicle.notes || null,
    };
  }
}
