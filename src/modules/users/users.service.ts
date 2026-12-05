import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { hashPassword } from '../../common/utils/password.util';
import { AccountStatus } from '@prisma/client';
import { CreateUserDto } from './dto/create-user.dto';
import { v4 as uuidv4 } from 'uuid';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async listUsers() {
    const users = await this.prisma.user.findMany({
      include: {
        role: true,
        driver: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return {
      users: users.map((user) => ({
        id: user.id,
        username: user.username,
        email: user.email,
        phone: user.phone,
        role: user.role.code,
        status: user.status,
        createdBy: user.createdBy,
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        driver: user.driver || null,
      })),
    };
  }

  async createUser(dto: CreateUserDto, actorUserId: string) {
    const phone =
      dto.phone ||
      `+62800${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 90 + 10)}`;

    const existing = await this.prisma.user.findFirst({
      where: {
        OR: [
          { username: dto.username },
          { phone },
          ...(dto.email ? [{ email: dto.email }] : []),
        ],
      },
    });

    if (existing) {
      throw new ConflictException({
        code: 'USER_ALREADY_EXISTS',
        message: 'User with this username, email, or phone already exists',
      });
    }

    const role = await this.prisma.role.findUnique({
      where: { code: dto.role },
    });

    if (!role) {
      throw new BadRequestException(`Role ${dto.role} does not exist`);
    }

    const passwordHash = await hashPassword(dto.password);
    const status: AccountStatus = dto.initialStatus || 'ACTIVE';

    return this.prisma.$transaction(async (tx: any) => {
      const user = await tx.user.create({
        data: {
          username: dto.username,
          email: dto.email || null,
          phone,
          passwordHash,
          roleId: role.id,
          status,
          createdBy: actorUserId,
        },
        include: { role: true },
      });

      let driver = null;
      if (dto.role === 'DRIVER') {
        driver = await tx.driver.create({
          data: {
            userId: user.id,
            employeeCode: `DRV-${uuidv4().slice(0, 8).toUpperCase()}`,
            displayName: dto.username,
            phone,
            operationalStatus: 'AVAILABLE',
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorUserId,
          action: 'USER_CREATED',
          entityType: 'USER',
          entityId: user.id,
          result: 'SUCCESS',
          afterJson: {
            username: user.username,
            role: user.role.code,
            status: user.status,
          },
        },
      });

      return {
        id: user.id,
        username: user.username,
        email: user.email,
        phone: user.phone,
        role: user.role.code,
        status: user.status,
        createdBy: user.createdBy,
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        driver,
      };
    });
  }

  async getUserById(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: {
          include: {
            rolePermissions: {
              include: { permission: true },
            },
          },
        },
        driver: {
          include: {
            assignments: {
              where: { status: 'ACTIVE' },
              include: { vehicle: true },
              take: 1,
            },
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const driver = await this.formatDriverWithVehicle(user.driver);

    return {
      id: user.id,
      username: user.username,
      email: user.email,
      phone: user.phone,
      status: user.status,
      role: user.role.code,
      permissions: user.role.rolePermissions.map((rp) => rp.permission.code),
      driver,
      createdAt: user.createdAt,
    };
  }

  private async formatDriverWithVehicle(driver: any) {
    if (!driver) {
      return null;
    }

    let vehicle = driver.assignments?.[0]?.vehicle || null;
    if (!vehicle && driver.activeVehicleId && this.prisma.vehicle?.findUnique) {
      vehicle = await this.prisma.vehicle.findUnique({
        where: { id: driver.activeVehicleId },
      });
    }

    const { assignments, ...driverFields } = driver;
    const formattedVehicle = vehicle
      ? {
          id: vehicle.id,
          plateNumber: vehicle.plateNumber,
          vehicleType: vehicle.vehicleType,
          capacityWeightKg: Number(vehicle.capacityWeightKg),
        }
      : null;

    return {
      ...driverFields,
      activeVehicleId: driverFields.activeVehicleId || formattedVehicle?.id || null,
      plateNumber: formattedVehicle?.plateNumber || null,
      vehicle: formattedVehicle,
    };
  }

  async updateUserRole(targetUserId: string, newRoleCode: string, actorUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      include: { role: true },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const newRole = await this.prisma.role.findUnique({
      where: { code: newRoleCode },
    });

    if (!newRole) {
      throw new BadRequestException(`Role ${newRoleCode} does not exist`);
    }

    const previousRole = user.role.code;

    // Update role in DB
    const updated = await this.prisma.user.update({
      where: { id: targetUserId },
      data: { roleId: newRole.id },
      include: { role: true },
    });

    // Revoke all active sessions for this user in DB
    await this.prisma.session.updateMany({
      where: { userId: targetUserId, isRevoked: false },
      data: { isRevoked: true },
    });

    // Write Redis user revocation key (TTL 15m) so JwtAuthGuard rejects older tokens immediately
    await this.redis.setRevocation(`revoked:user:${targetUserId}`, 900);

    // Publish Realtime revocation event
    await this.redis.publish(
      'security:revocation',
      JSON.stringify({
        type: 'USER_REVOKED',
        userId: targetUserId,
        reason: 'ROLE_CHANGED',
        timestamp: new Date().toISOString(),
      }),
    );

    // Audit Log
    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action: 'ROLE_CHANGED',
        entityType: 'USER',
        entityId: targetUserId,
        result: 'SUCCESS',
        beforeJson: { role: previousRole },
        afterJson: { role: newRole.code },
      },
    });

    return {
      id: updated.id,
      username: updated.username,
      role: updated.role.code,
    };
  }

  async updateUserStatus(targetUserId: string, status: AccountStatus, actorUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const previousStatus = user.status;

    const updated = await this.prisma.user.update({
      where: { id: targetUserId },
      data: { status },
    });

    if (status === 'SUSPENDED' || status === 'DISABLED') {
      // Revoke all sessions in DB
      await this.prisma.session.updateMany({
        where: { userId: targetUserId, isRevoked: false },
        data: { isRevoked: true },
      });

      // Write Redis revocation key
      await this.redis.setRevocation(`revoked:user:${targetUserId}`, 900);

      // Publish Realtime revocation event
      await this.redis.publish(
        'security:revocation',
        JSON.stringify({
          type: 'USER_REVOKED',
          userId: targetUserId,
          reason: `ACCOUNT_${status}`,
        }),
      );
    }

    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action: 'ACCOUNT_STATUS_CHANGED',
        entityType: 'USER',
        entityId: targetUserId,
        result: 'SUCCESS',
        beforeJson: { status: previousStatus },
        afterJson: { status },
      },
    });

    return {
      id: updated.id,
      username: updated.username,
      status: updated.status,
    };
  }

  async adminResetPassword(targetUserId: string, newPass: string, actorUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const passwordHash = await hashPassword(newPass);

    await this.prisma.user.update({
      where: { id: targetUserId },
      data: { passwordHash },
    });

    // Revoke all active sessions
    await this.prisma.session.updateMany({
      where: { userId: targetUserId, isRevoked: false },
      data: { isRevoked: true },
    });
    await this.redis.setRevocation(`revoked:user:${targetUserId}`, 900);

    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action: 'ADMIN_PASSWORD_RESET',
        entityType: 'USER',
        entityId: targetUserId,
        result: 'SUCCESS',
      },
    });

    // Publish Realtime revocation event
    await this.redis.publish(
      'security:revocation',
      JSON.stringify({
        type: 'USER_REVOKED',
        userId: targetUserId,
        reason: 'ADMIN_PASSWORD_RESET',
        timestamp: new Date().toISOString(),
      }),
    );

    return { reset: true, userId: targetUserId };
  }

  async revokeUserSessions(targetUserId: string, actorUserId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    const revoked = await this.prisma.session.updateMany({
      where: { userId: targetUserId, isRevoked: false },
      data: { isRevoked: true },
    });

    await this.redis.setRevocation(`revoked:user:${targetUserId}`, 900);

    await this.redis.publish(
      'security:revocation',
      JSON.stringify({
        type: 'USER_REVOKED',
        userId: targetUserId,
        reason: 'ADMIN_SESSION_REVOKED',
        timestamp: new Date().toISOString(),
      }),
    );

    await this.prisma.auditLog.create({
      data: {
        actorUserId,
        action: 'SESSION_REVOKED',
        entityType: 'USER',
        entityId: targetUserId,
        result: 'SUCCESS',
        afterJson: { revokedCount: revoked.count },
      },
    });

    return {
      revoked: true,
      userId: targetUserId,
      revokedCount: revoked.count,
    };
  }
}
