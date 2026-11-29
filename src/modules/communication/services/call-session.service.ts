import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  HttpException,
  HttpStatus,
  Logger,
  Inject,
  forwardRef,
} from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { RedisService } from '../../../common/redis/redis.service';
import { TurnCredentialService } from './turn-credential.service';
import { InitiateCallDto } from '../dto/initiate-call.dto';
import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway';
import { formatRealtimeEvent } from '../../realtime/dto/realtime-envelope.dto';
import { RealtimeSessionType, RealtimeSessionStatus } from '@prisma/client';

const ACTIVE_CALL_LIFETIME_MS = 60 * 60 * 1000;

export interface UserActor {
  userId: string;
  role: string;
  driverId?: string | null;
  deviceId?: string;
}

@Injectable()
export class CallSessionService {
  private readonly logger = new Logger(CallSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly turnCredentialService: TurnCredentialService,
    @Inject(forwardRef(() => RealtimeGateway))
    private readonly realtimeGateway?: RealtimeGateway,
  ) {}

  async initiateCallSession(dto: InitiateCallDto, actor: UserActor) {
    if (actor.role !== 'OWNER' && actor.role !== 'ADMIN' && actor.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only Owner or Admin can initiate a call session to a Driver',
      });
    }

    const driver = await this.prisma.driver.findUnique({
      where: { id: dto.driverId },
      include: { user: true },
    });

    if (!driver) {
      throw new NotFoundException({
        code: 'DRIVER_NOT_FOUND',
        message: `Driver with ID ${dto.driverId} not found`,
      });
    }

    const driverName = driver?.displayName || driver?.user?.username || 'Driver Armada';

    // How long an invite keeps ringing before it is auto-expired
    const pendingTimeoutMs = 45000;

    // Reuse an invite that is still ringing instead of creating a new session.
    // Retrying a call that the driver has not answered yet must not burn the
    // rate-limit budget, and the driver should simply be re-rung.
    if (dto.deliveryId) {
      const pending = await this.prisma.realtimeSession.findFirst({
        where: {
          ownerId: actor.userId,
          driverId: dto.driverId,
          deliveryId: dto.deliveryId,
          type: dto.type,
          status: 'PENDING',
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      });

      if (pending) {
        const extendedExpiry = new Date(Date.now() + pendingTimeoutMs);
        const refreshed = await this.prisma.realtimeSession.update({
          where: { id: pending.id },
          data: { expiresAt: extendedExpiry },
        });

        const turnCredentials = this.turnCredentialService.generateEphemeralCredentials(
          actor.userId,
          3600,
        );

        this.broadcastCallInvite(
          refreshed.id,
          dto.driverId,
          refreshed.type as 'VOICE_PTT' | 'VIDEO',
          actor,
          turnCredentials,
        );

        setTimeout(async () => {
          await this.handlePendingTimeout(refreshed.id);
        }, pendingTimeoutMs);

        return {
          sessionId: refreshed.id,
          type: refreshed.type,
          ownerId: refreshed.ownerId,
          driverId: refreshed.driverId,
          driverName,
          deliveryId: refreshed.deliveryId,
          status: refreshed.status,
          createdAt: refreshed.createdAt,
          expiresAt: refreshed.expiresAt,
          turnCredentials,
        };
      }
    }

    // Rate Limit: configurable call invites per 60 seconds per user
    const inviteLimit = Number(process.env.CALL_INVITE_RATE_LIMIT ?? 12);
    const rateCount = await this.redisService.incrRateLimit(
      `throttle:call:invite:${actor.userId}`,
      60,
    );
    if (rateCount > inviteLimit) {
      throw new HttpException(
        {
          code: 'RATE_LIMIT_EXCEEDED',
          message: `Call invitation rate limit exceeded (Max ${inviteLimit} invites/min).`,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (actor.role === 'OWNER' && dto.deliveryId) {
      const delivery = await this.prisma.delivery.findUnique({
        where: { id: dto.deliveryId },
        select: { createdBy: true, driverId: true },
      });
      if (!delivery || delivery.createdBy !== actor.userId) {
        throw new ForbiddenException({
          code: 'RESOURCE_FORBIDDEN',
          message: 'You are not authorized to initiate a call for this delivery',
        });
      }
      if (delivery.driverId !== dto.driverId) {
        throw new ConflictException({
          code: 'DRIVER_DELIVERY_MISMATCH',
          message: 'Call driver must be assigned to the requested delivery',
        });
      }
    }

    // A different call type must not be answered by an invite that is still
    // ringing from the previous attempt (PTT dialog opening a video session).
    if (dto.deliveryId) {
      await this.prisma.realtimeSession.updateMany({
        where: {
          ownerId: actor.userId,
          driverId: dto.driverId,
          deliveryId: dto.deliveryId,
          status: 'PENDING',
          type: { not: dto.type },
        },
        data: { status: 'TIMEOUT' },
      });
    }

    // Generate Ephemeral TURN Credentials (RFC 7635)
    const turnCredentials = this.turnCredentialService.generateEphemeralCredentials(actor.userId, 3600);

    const expiresAt = new Date(Date.now() + pendingTimeoutMs);

    const session = await this.prisma.realtimeSession.create({
      data: {
        type: dto.type,
        ownerId: actor.userId,
        driverId: dto.driverId,
        deliveryId: dto.deliveryId || null,
        status: 'PENDING',
        expiresAt,
      },
    });

    // Schedule 30s pending call watchdog timeout
    setTimeout(async () => {
      await this.handlePendingTimeout(session.id);
    }, pendingTimeoutMs);

    await this.prisma.auditLog.create({
      data: {
        actorUserId: actor.userId,
        action: dto.type === 'VOICE_PTT' ? 'VOICE_SESSION_STARTED' : 'VIDEO_REQUESTED',
        entityType: 'REALTIME_SESSION',
        entityId: session.id,
        result: 'SUCCESS',
      },
    });

    // Broadcast call invitation via WebSocket
    this.broadcastCallInvite(session.id, dto.driverId, dto.type, actor, turnCredentials);

    return {
      sessionId: session.id,
      type: session.type,
      ownerId: session.ownerId,
      driverId: session.driverId,
      driverName,
      deliveryId: session.deliveryId,
      status: session.status,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      turnCredentials,
    };
  }

  async respondToCallSession(sessionId: string, action: 'ACCEPT' | 'DECLINE', actor: UserActor) {
    const session = await this.prisma.realtimeSession.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException({
        code: 'CALL_SESSION_NOT_FOUND',
        message: `Call session ${sessionId} not found`,
      });
    }

    if (!this.isAuthorizedParticipant(session, actor)) {
      throw new ForbiddenException({
        code: 'RESOURCE_FORBIDDEN',
        message: 'You are not a participant in this call session',
      });
    }

    const now = new Date();
    if (session.expiresAt <= now) {
      throw new ConflictException({
        code: 'CALL_SESSION_EXPIRED',
        message: 'Call session has expired',
      });
    }

    if (session.status !== 'PENDING') {
      throw new ConflictException({
        code: 'INVALID_CALL_STATE',
        message: `Cannot respond to call in status ${session.status}. Expected PENDING`,
      });
    }

    const newStatus: RealtimeSessionStatus = action === 'ACCEPT' ? 'ACTIVE' : 'DECLINED';
    const claimed = await this.prisma.realtimeSession.updateMany({
      where: {
        id: sessionId,
        status: 'PENDING',
        expiresAt: { gt: now },
      },
      data: {
        status: newStatus,
        startedAt: action === 'ACCEPT' ? now : null,
        ...(action === 'ACCEPT' ? { expiresAt: new Date(now.getTime() + ACTIVE_CALL_LIFETIME_MS) } : {}),
      },
    });

    if (claimed.count !== 1) {
      const current = await this.prisma.realtimeSession.findUnique({ where: { id: sessionId } });
      if (current && current.expiresAt <= new Date()) {
        throw new ConflictException({
          code: 'CALL_SESSION_EXPIRED',
          message: 'Call session has expired',
        });
      }
      throw new ConflictException({
        code: 'INVALID_CALL_STATE',
        message: `Cannot respond to call in status ${current?.status || session.status}. Expected PENDING`,
      });
    }

    const updated = await this.prisma.realtimeSession.findUnique({ where: { id: sessionId } });

    await this.prisma.auditLog.create({
      data: {
        actorUserId: actor.userId,
        action: action === 'ACCEPT' ? 'VIDEO_ACCEPTED' : 'VIDEO_DECLINED',
        entityType: 'REALTIME_SESSION',
        entityId: sessionId,
        result: 'SUCCESS',
      },
    });

    // Broadcast call response to caller / session participants
    this.broadcastCallResponded(session.id, newStatus, actor);

    return updated;
  }

  async endCallSession(sessionId: string, actor: UserActor) {
    const session = await this.prisma.realtimeSession.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException({
        code: 'CALL_SESSION_NOT_FOUND',
        message: `Call session ${sessionId} not found`,
      });
    }

    if (!this.isAuthorizedParticipant(session, actor)) {
      throw new ForbiddenException({
        code: 'RESOURCE_FORBIDDEN',
        message: 'You are not a participant in this call session',
      });
    }

    if (session.status === 'ENDED') {
      return session;
    }

    const updated = await this.prisma.realtimeSession.update({
      where: { id: sessionId },
      data: {
        status: 'ENDED',
        endedAt: new Date(),
      },
    });

    await this.prisma.auditLog.create({
      data: {
        actorUserId: actor.userId,
        action: 'CALL_SESSION_ENDED',
        entityType: 'REALTIME_SESSION',
        entityId: sessionId,
        result: 'SUCCESS',
      },
    });

    this.broadcastCallEnded(session.id, 'USER_HANGUP', actor);

    return updated;
  }

  async authorizeSignal(sessionId: string, actor: UserActor) {
    const session = await this.prisma.realtimeSession.findUnique({
      where: { id: sessionId },
    });

    if (!session) {
      throw new NotFoundException({
        code: 'CALL_SESSION_NOT_FOUND',
        message: `Call session ${sessionId} not found`,
      });
    }

    if (!this.isAuthorizedParticipant(session, actor)) {
      throw new ForbiddenException({
        code: 'RESOURCE_FORBIDDEN',
        message: 'You are not a participant in this call session',
      });
    }

    if (session.status !== 'ACTIVE' || session.expiresAt <= new Date()) {
      throw new ConflictException({
        code: 'INVALID_CALL_STATE',
        message: `Cannot signal call in status ${session.status}`,
      });
    }

    return session;
  }

  private isAuthorizedParticipant(session: { ownerId: string; driverId: string }, actor: UserActor): boolean {
    if (actor.role === 'ADMIN' || actor.role === 'SUPER_ADMIN') {
      return true;
    }
    return session.ownerId === actor.userId || (!!actor.driverId && session.driverId === actor.driverId);
  }

  private async handlePendingTimeout(sessionId: string) {
    try {
      const session = await this.prisma.realtimeSession.findUnique({ where: { id: sessionId } });
      if (session && session.status === 'PENDING') {
        const claimed = await this.prisma.realtimeSession.updateMany({
          where: {
            id: sessionId,
            status: 'PENDING',
            expiresAt: { lte: new Date() },
          },
          data: { status: 'TIMEOUT' },
        });

        if (claimed.count === 1) {
          this.logger.log(`Call session ${sessionId} timed out after 30s unanswered`);
          this.broadcastCallEnded(sessionId, 'TIMEOUT', { userId: session.ownerId, role: 'SYSTEM' });
        }
      }
    } catch (err: unknown) {
      this.logger.warn(`Failed to process call timeout for ${sessionId}: ${err}`);
    }
  }

  private broadcastCallInvite(sessionId: string, driverId: string, type: RealtimeSessionType, actor: UserActor, turnCredentials: any) {
    if (this.realtimeGateway && this.realtimeGateway.server) {
      const envelope = formatRealtimeEvent(
        'webrtc.call.invite',
        { sessionId, type, driverId, turnCredentials },
        { userId: actor.userId, role: actor.role, driverId: actor.driverId || null },
      );
      this.realtimeGateway.server.to(`driver:${driverId}`).emit('webrtc.call.invite', envelope);
    }
  }

  private broadcastCallResponded(sessionId: string, status: RealtimeSessionStatus, actor: UserActor) {
    if (this.realtimeGateway && this.realtimeGateway.server) {
      const envelope = formatRealtimeEvent(
        'webrtc.call.respond',
        { sessionId, status },
        { userId: actor.userId, role: actor.role, driverId: actor.driverId || null },
      );
      this.realtimeGateway.server.to(`session:${sessionId}`).emit('webrtc.call.respond', envelope);
    }
  }

  private broadcastCallEnded(sessionId: string, reason: string, actor: UserActor) {
    if (this.realtimeGateway && this.realtimeGateway.server) {
      const envelope = formatRealtimeEvent(
        'webrtc.call.ended',
        { sessionId, status: 'ENDED', reason },
        { userId: actor.userId, role: actor.role, driverId: actor.driverId || null },
      );
      this.realtimeGateway.server.to(`session:${sessionId}`).emit('webrtc.call.ended', envelope);
    }
  }
}
