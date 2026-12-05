import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  UnprocessableEntityException,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { CreateDeliveryDto } from '../dto/create-delivery.dto';
import { AssignDeliveryDto } from '../dto/assign-delivery.dto';
import { CancelDeliveryDto } from '../dto/cancel-delivery.dto';
import { DeliveryStatus } from '@prisma/client';
import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway';
import { formatRealtimeEvent } from '../../realtime/dto/realtime-envelope.dto';
import { v4 as uuidv4 } from 'uuid';

export interface DeliveryActor {
  userId: string;
  role: string;
  driverId?: string | null;
  organizationId?: string | null;
}

const TERMINAL_DELIVERY_STATUSES: DeliveryStatus[] = ['COMPLETED', 'CANCELLED', 'FAILED'];

@Injectable()
export class DeliveriesService {
  private readonly logger = new Logger(DeliveriesService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => RealtimeGateway))
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async getDeliveries(actor: DeliveryActor) {
    const where: any = {};
    if (actor.role === 'DRIVER') {
      if (!actor.driverId) return [];
      where.driverId = actor.driverId;
    } else if (actor.role === 'OWNER') {
      if (actor.organizationId) {
        where.OR = [
          { createdBy: actor.userId },
          { organizationId: actor.organizationId },
        ];
      } else {
        where.createdBy = actor.userId;
      }
    }

    const deliveries = await this.prisma.delivery.findMany({
      where,
      include: {
        driver: true,
        vehicle: true,
        items: true,
        stops: {
          orderBy: { sequence: 'asc' },
          include: { proofOfDelivery: true },
        },
        routes: { orderBy: { version: 'desc' }, take: 1 },
      },
      orderBy: { createdAt: 'desc' },
    });

    const metaByDeliveryId = new Map<string, any>();
    if (deliveries.length > 0 && this.prisma.auditLog?.findMany) {
      const logs =
        (await this.prisma.auditLog.findMany({
          where: {
            entityType: 'DELIVERY',
            action: 'DELIVERY_CREATED',
            entityId: { in: deliveries.map((d: any) => d.id) },
          },
          orderBy: { createdAt: 'desc' },
        })) || [];

      for (const log of logs) {
        if (log?.entityId && !metaByDeliveryId.has(log.entityId)) {
          metaByDeliveryId.set(log.entityId, log.afterJson || null);
        }
      }
    }

    return deliveries.map((delivery: any) =>
      this.formatDelivery(delivery, metaByDeliveryId.get(delivery.id) || null),
    );
  }

  async getDeliveryById(id: string, actor: DeliveryActor) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id },
      include: {
        driver: true,
        vehicle: true,
        items: true,
        stops: {
          orderBy: { sequence: 'asc' },
          include: { proofOfDelivery: true },
        },
        routes: { orderBy: { version: 'desc' }, take: 1 },
      },
    });

    if (!delivery) {
      throw new NotFoundException({
        code: 'DELIVERY_NOT_FOUND',
        message: `Delivery with ID ${id} not found`,
      });
    }

    // Object-level ownership checks for both assigned drivers and owners.
    if (actor.role === 'DRIVER' && (!actor.driverId || delivery.driverId !== actor.driverId)) {
      throw new ForbiddenException({
        code: 'RESOURCE_FORBIDDEN',
        message: 'You are not assigned to this delivery',
      });
    }
    if (actor.role === 'OWNER') {
      const isCreator = delivery.createdBy === actor.userId;
      const isSameOrg = actor.organizationId && delivery.organizationId === actor.organizationId;
      if (!isCreator && !isSameOrg) {
        throw new ForbiddenException({
          code: 'RESOURCE_FORBIDDEN',
          message: 'You are not authorized to access this delivery',
        });
      }
    }

    let createdMeta: any = null;
    if (this.prisma.auditLog?.findFirst) {
      const log = await this.prisma.auditLog.findFirst({
        where: {
          entityType: 'DELIVERY',
          action: 'DELIVERY_CREATED',
          entityId: delivery.id,
        },
        orderBy: { createdAt: 'desc' },
      });
      createdMeta = log?.afterJson || null;
    } else if (this.prisma.auditLog?.findMany) {
      const logs =
        (await this.prisma.auditLog.findMany({
          where: {
            entityType: 'DELIVERY',
            action: 'DELIVERY_CREATED',
            entityId: delivery.id,
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        })) || [];
      createdMeta = logs[0]?.afterJson || null;
    }

    return this.formatDelivery(delivery, createdMeta);
  }

  async createDelivery(dto: CreateDeliveryDto, creatorUserId: string) {
    const existingCode = await this.prisma.delivery.findUnique({
      where: { deliveryCode: dto.deliveryCode },
    });

    if (existingCode) {
      throw new BadRequestException({
        code: 'DUPLICATE_DELIVERY_CODE',
        message: `Delivery code ${dto.deliveryCode} already exists`,
      });
    }

    const creator = this.prisma.user?.findUnique
      ? await this.prisma.user.findUnique({
          where: { id: creatorUserId },
          select: { organizationId: true },
        })
      : null;

    return this.prisma.$transaction(async (tx: any) => {
      const delivery = await tx.delivery.create({
        data: {
          deliveryCode: dto.deliveryCode,
          status: 'DRAFT',
          routeMode: 'RECOMMENDED_2OPT',
          plannedStartAt: dto.plannedStartAt ? new Date(dto.plannedStartAt) : null,
          createdBy: creatorUserId,
          ...(creator?.organizationId ? { organizationId: creator.organizationId } : {}),
        },
      });

      // Insert Items
      await tx.deliveryItem.createMany({
        data: dto.items.map((item: any) => ({
          deliveryId: delivery.id,
          itemCode: item.itemCode,
          itemName: item.itemName,
          quantity: item.quantity,
          unit: item.unit,
          weightKg: item.weightKg || null,
          volumeM3: item.volumeM3 || null,
        })),
      });

      // Insert Stops (PostGIS sync trigger will execute automatically)
      for (const stop of dto.stops) {
        const stopId = uuidv4();
        await tx.$executeRaw`
          INSERT INTO delivery_stops (
            id, delivery_id, sequence, destination_name, address,
            latitude, longitude, geom, geofence_radius_m, status
          ) VALUES (
            ${stopId}::uuid,
            ${delivery.id}::uuid,
            ${stop.sequence},
            ${stop.destinationName},
            ${stop.address},
            ${stop.latitude},
            ${stop.longitude},
            ST_SetSRID(ST_MakePoint(${stop.longitude}, ${stop.latitude}), 4326),
            ${stop.geofenceRadiusM || 100},
            'PENDING'
          )
        `;
      }

      const afterJson: Record<string, string> = {};
      if (dto.customerName) afterJson.customerName = dto.customerName;
      if (dto.notes) afterJson.notes = dto.notes;

      await tx.auditLog.create({
        data: {
          actorUserId: creatorUserId,
          action: 'DELIVERY_CREATED',
          entityType: 'DELIVERY',
          entityId: delivery.id,
          result: 'SUCCESS',
          ...(Object.keys(afterJson).length > 0 ? { afterJson } : {}),
        },
      });

      return delivery;
    });
  }

  async assignDelivery(deliveryId: string, dto: AssignDeliveryDto, actor: DeliveryActor) {
    const delivery = await this.getDeliveryById(deliveryId, actor);

    if (delivery.status !== 'DRAFT' && delivery.status !== 'ASSIGNED') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: `Cannot assign delivery in state ${delivery.status}. Expected DRAFT or ASSIGNED`,
      });
    }

    const driver = await this.prisma.driver.findUnique({ where: { id: dto.driverId } });
    if (!driver) {
      throw new NotFoundException({ code: 'DRIVER_NOT_FOUND', message: 'Driver not found' });
    }

    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: dto.vehicleId } });
    if (!vehicle) {
      throw new NotFoundException({ code: 'VEHICLE_NOT_FOUND', message: 'Vehicle not found' });
    }

    const updated = await this.prisma.delivery.update({
      where: { id: deliveryId },
      data: {
        driverId: dto.driverId,
        vehicleId: dto.vehicleId,
        status: 'ASSIGNED',
      },
    });

    await this.prisma.auditLog.create({
      data: {
        actorUserId: actor.userId,
        action: 'DELIVERY_ASSIGNED',
        entityType: 'DELIVERY',
        entityId: deliveryId,
        result: 'SUCCESS',
        afterJson: {
          driverId: dto.driverId,
          vehicleId: dto.vehicleId,
          ...(dto.notes ? { notes: dto.notes } : {}),
        },
      },
    });

    this.broadcastStatusChanged(deliveryId, 'ASSIGNED', actor);

    return updated;
  }

  async acceptDelivery(deliveryId: string, actorDriverId: string, actorUserId: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id: deliveryId } });

    if (!delivery) {
      throw new NotFoundException({ code: 'DELIVERY_NOT_FOUND', message: 'Delivery not found' });
    }

    if (delivery.driverId !== actorDriverId) {
      throw new ForbiddenException({
        code: 'RESOURCE_FORBIDDEN',
        message: 'You are not the assigned driver for this delivery',
      });
    }

    if (delivery.status !== 'ASSIGNED') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: `Cannot accept delivery in state ${delivery.status}. Expected ASSIGNED`,
      });
    }

    const updated = await this.prisma.delivery.update({
      where: { id: deliveryId },
      data: { status: 'ACCEPTED' },
    });

    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action: 'DELIVERY_ACCEPTED',
        entityType: 'DELIVERY',
        entityId: deliveryId,
        result: 'SUCCESS',
      },
    });

    this.broadcastStatusChanged(deliveryId, 'ACCEPTED', { userId: actorUserId, role: 'DRIVER', driverId: actorDriverId });

    return updated;
  }

  async startDelivery(deliveryId: string, actorDriverId: string, actorUserId: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id: deliveryId } });

    if (!delivery) {
      throw new NotFoundException({ code: 'DELIVERY_NOT_FOUND', message: 'Delivery not found' });
    }

    if (delivery.driverId !== actorDriverId) {
      throw new ForbiddenException({
        code: 'RESOURCE_FORBIDDEN',
        message: 'You are not the assigned driver for this delivery',
      });
    }

    if (delivery.status !== 'ACCEPTED') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: `Cannot start delivery in state ${delivery.status}. Expected ACCEPTED`,
      });
    }

    const updated = await this.prisma.delivery.update({
      where: { id: deliveryId },
      data: {
        status: 'EN_ROUTE',
        startedAt: new Date(),
      },
    });

    if (this.prisma.driver?.updateMany) {
      await this.prisma.driver.updateMany({
        where: {
          id: actorDriverId,
          operationalStatus: { not: 'EMERGENCY' },
        },
        data: { operationalStatus: 'ON_DELIVERY' },
      });
    } else if (this.prisma.driver?.findUnique && this.prisma.driver?.update) {
      const driver = await this.prisma.driver.findUnique({ where: { id: actorDriverId } });
      if (driver && driver.operationalStatus !== 'EMERGENCY') {
        await this.prisma.driver.update({
          where: { id: actorDriverId },
          data: { operationalStatus: 'ON_DELIVERY' },
        });
      }
    }

    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action: 'DELIVERY_STARTED',
        entityType: 'DELIVERY',
        entityId: deliveryId,
        result: 'SUCCESS',
      },
    });

    this.broadcastStatusChanged(deliveryId, 'EN_ROUTE', { userId: actorUserId, role: 'DRIVER', driverId: actorDriverId });

    return updated;
  }

  async completeDelivery(deliveryId: string, actor: DeliveryActor) {
    const delivery = await this.getDeliveryById(deliveryId, actor);

    if (delivery.status === 'COMPLETED') {
      return {
        status: 'COMPLETED',
        alreadyCompleted: true,
        deliveryId,
      };
    }

    if (delivery.status !== 'EN_ROUTE') {
      throw new ConflictException({
        code: 'INVALID_STATE_TRANSITION',
        message: `Cannot complete delivery in status ${delivery.status}. Expected EN_ROUTE`,
      });
    }

    const updated = await this.prisma.$transaction(async (tx: any) => {
      const isEligible = await this.evaluateDeliveryCompletion(deliveryId, tx);

      if (!isEligible.completed) {
        throw new ConflictException({
          code: 'UNFINISHED_STOPS_REMAIN',
          message: 'Cannot complete delivery: unfinished or active stops remain',
          unfinishedStops: isEligible.unfinishedStops,
        });
      }

      const finalStatus = isEligible.targetStatus || 'COMPLETED';
      const claimed = await tx.delivery.updateMany({
        where: { id: deliveryId, status: 'EN_ROUTE' },
        data: { status: finalStatus, completedAt: new Date() },
      });

      if (claimed.count !== 1) {
        throw new ConflictException({
          code: 'INVALID_STATE_TRANSITION',
          message: 'Delivery state changed before completion could be recorded',
        });
      }

      const result = await tx.delivery.findUnique({ where: { id: deliveryId } });
      await this.syncDriverAvailableIfIdle(tx, result?.driverId || delivery.driverId, deliveryId);
      await tx.auditLog.create({
        data: {
          actorUserId: actor.userId,
          action: finalStatus === 'COMPLETED' ? 'DELIVERY_COMPLETED' : 'DELIVERY_FAILED',
          entityType: 'DELIVERY',
          entityId: deliveryId,
          result: 'SUCCESS',
        },
      });
      return result;
    });

    this.broadcastStatusChanged(deliveryId, updated.status, actor);

    return updated;
  }

  async cancelDelivery(deliveryId: string, dto: CancelDeliveryDto, actor: DeliveryActor) {
    const delivery = await this.getDeliveryById(deliveryId, actor);

    const updated = await this.prisma.$transaction(async (tx: any) => {
      const claimed = await tx.delivery.updateMany({
        where: {
          id: deliveryId,
          status: { notIn: TERMINAL_DELIVERY_STATUSES },
        },
        data: { status: 'CANCELLED' },
      });

      if (claimed.count !== 1) {
        throw new ConflictException({
          code: 'TERMINAL_STATE_CANNOT_BE_CANCELLED',
          message: 'Delivery is already in a terminal state and cannot be cancelled',
        });
      }

      const result = await tx.delivery.findUnique({ where: { id: deliveryId } });
      await this.syncDriverAvailableIfIdle(tx, result?.driverId || delivery.driverId, deliveryId);
      await tx.auditLog.create({
        data: {
          actorUserId: actor.userId,
          action: 'DELIVERY_CANCELLED',
          entityType: 'DELIVERY',
          entityId: deliveryId,
          result: 'SUCCESS',
          afterJson: { reason: dto.reason },
        },
      });
      return result;
    });

    this.broadcastStatusChanged(deliveryId, 'CANCELLED', actor);

    return updated;
  }

  async failDelivery(deliveryId: string, dto: CancelDeliveryDto, actor: DeliveryActor) {
    const delivery = await this.getDeliveryById(deliveryId, actor);

    const updated = await this.prisma.$transaction(async (tx: any) => {
      const claimed = await tx.delivery.updateMany({
        where: {
          id: deliveryId,
          status: { notIn: TERMINAL_DELIVERY_STATUSES },
        },
        data: { status: 'FAILED', completedAt: new Date() },
      });

      if (claimed.count !== 1) {
        throw new ConflictException({
          code: 'TERMINAL_STATE_CANNOT_BE_FAILED',
          message: 'Delivery is already in a terminal state and cannot be marked as failed',
        });
      }

      const result = await tx.delivery.findUnique({ where: { id: deliveryId } });
      await this.syncDriverAvailableIfIdle(tx, result?.driverId || delivery.driverId, deliveryId);
      await tx.auditLog.create({
        data: {
          actorUserId: actor.userId,
          action: 'DELIVERY_FAILED',
          entityType: 'DELIVERY',
          entityId: deliveryId,
          result: 'SUCCESS',
          afterJson: { reason: dto.reason },
        },
      });
      return result;
    });

    this.broadcastStatusChanged(deliveryId, 'FAILED', actor);

    return updated;
  }

  /**
   * Single Source of Truth completion evaluator.
   * Checks if ALL stops are terminal (DELIVERED, FAILED, SKIPPED).
   * - If at least 1 stop is DELIVERED -> targetStatus: COMPLETED.
   * - If 0 stops are DELIVERED (all FAILED/SKIPPED) -> targetStatus: FAILED.
   */
  async evaluateDeliveryCompletion(deliveryId: string, tx?: any): Promise<{ completed: boolean; targetStatus?: 'COMPLETED' | 'FAILED'; unfinishedStops?: any[] }> {
    const client = tx || this.prisma;
    const stops = await client.deliveryStop.findMany({
      where: { deliveryId },
    });

    if (!stops || stops.length === 0) {
      return { completed: false };
    }

    const terminalStatuses = new Set(['DELIVERED', 'FAILED', 'SKIPPED']);
    const unfinishedStops = stops.filter((s: any) => !terminalStatuses.has(s.status));

    if (unfinishedStops.length > 0) {
      return { completed: false, unfinishedStops };
    }

    const hasDeliveredStop = stops.some((s: any) => s.status === 'DELIVERED');
    const targetStatus = hasDeliveredStop ? 'COMPLETED' : 'FAILED';

    return { completed: true, targetStatus };
  }

  /**
   * Helper method to automatically mark delivery as COMPLETED or FAILED if eligible.
   */
  async completeDeliveryIfEligible(deliveryId: string, actor: DeliveryActor) {
    try {
      const updated = await this.prisma.$transaction(async (tx: any) => {
        const evaluation = await this.evaluateDeliveryCompletion(deliveryId, tx);
        if (!evaluation.completed || !evaluation.targetStatus) {
          return null;
        }

        const claimed = await tx.delivery.updateMany({
          where: { id: deliveryId, status: 'EN_ROUTE' },
          data: { status: evaluation.targetStatus, completedAt: new Date() },
        });

        if (claimed.count !== 1) {
          return null;
        }

        const result = await tx.delivery.findUnique({ where: { id: deliveryId } });
        await this.syncDriverAvailableIfIdle(tx, result?.driverId, deliveryId);
        return result;
      });

      if (updated) {
        this.broadcastStatusChanged(deliveryId, updated.status, actor);
      }
    } catch (err: unknown) {
      this.logger.warn(`Failed to auto-complete delivery ${deliveryId}: ${err}`);
    }
  }

  private formatDelivery(delivery: any, createdMeta: any = null) {
    const items = Array.isArray(delivery.items) ? delivery.items : [];
    const stops = Array.isArray(delivery.stops) ? delivery.stops : [];

    const totalItems = items.reduce(
      (sum: number, item: any) => sum + Number(item.quantity || 0),
      0,
    );
    const rawWeightKg = items.reduce(
      (sum: number, item: any) =>
        sum + Number(item.weightKg || 0) * Number(item.quantity || 1),
      0,
    );
    const totalWeightKg = Number(rawWeightKg.toFixed(4));

    const customerName = createdMeta?.customerName || null;
    const clientName = customerName || stops[0]?.destinationName || null;
    const notes = createdMeta?.notes || null;

    const formattedStops = stops.map((stop: any) => {
      const podRecord = stop.proofOfDelivery;
      return {
        ...stop,
        pod: podRecord
          ? {
              podId: podRecord.id,
              receiverName: podRecord.receiverName,
              photoFileId: podRecord.photoFileId || null,
              signatureFileId: podRecord.signatureFileId || null,
              photoUrl: podRecord.photoFileId
                ? `/v1/files/${podRecord.photoFileId}/download`
                : null,
              signatureUrl: podRecord.signatureFileId
                ? `/v1/files/${podRecord.signatureFileId}/download`
                : null,
              notes: podRecord.notes || null,
              submittedAt: podRecord.createdAt || podRecord.completedAt || null,
              completedAt: podRecord.completedAt || null,
            }
          : null,
      };
    });

    return {
      ...delivery,
      totalItems,
      totalWeightKg,
      customerName,
      clientName,
      notes,
      stops: formattedStops,
    };
  }

  private async syncDriverAvailableIfIdle(
    tx: any,
    driverId?: string | null,
    excludeDeliveryId?: string,
  ): Promise<void> {
    if (!driverId || !tx?.delivery?.findFirst) {
      return;
    }

    const otherActiveDelivery = await tx.delivery.findFirst({
      where: {
        driverId,
        status: 'EN_ROUTE',
        ...(excludeDeliveryId ? { id: { not: excludeDeliveryId } } : {}),
      },
      select: { id: true },
    });

    if (otherActiveDelivery) {
      return;
    }

    if (tx.driver?.updateMany) {
      await tx.driver.updateMany({
        where: {
          id: driverId,
          operationalStatus: 'ON_DELIVERY',
        },
        data: { operationalStatus: 'AVAILABLE' },
      });
    } else if (tx.driver?.findUnique && tx.driver?.update) {
      const driver = await tx.driver.findUnique({ where: { id: driverId } });
      if (driver && driver.operationalStatus === 'ON_DELIVERY') {
        await tx.driver.update({
          where: { id: driverId },
          data: { operationalStatus: 'AVAILABLE' },
        });
      }
    }
  }

  private broadcastStatusChanged(deliveryId: string, newStatus: DeliveryStatus, actor: DeliveryActor) {
    if (this.realtimeGateway && this.realtimeGateway.server) {
      const envelope = formatRealtimeEvent(
        'delivery.status_changed',
        { deliveryId, status: newStatus },
        {
          userId: actor.userId,
          role: actor.role,
          driverId: actor.driverId || null,
        },
      );
      this.realtimeGateway.server.to(`delivery:${deliveryId}`).emit('delivery.status_changed', envelope);
      this.realtimeGateway.server.to('fleet:monitoring').emit('delivery.status_changed', envelope);
    }
  }
}
