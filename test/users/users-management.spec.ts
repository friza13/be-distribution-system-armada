import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateUserDto } from '../../src/modules/users/dto/create-user.dto';
import { UsersService } from '../../src/modules/users/users.service';

describe('Users Management', () => {
  describe('CreateUserDto validation', () => {
    it('accepts valid user payload without phone and with initialStatus', async () => {
      const dto = plainToInstance(CreateUserDto, {
        username: 'driver_baru',
        email: 'driver@example.com',
        password: 'Password123!',
        role: 'DRIVER',
        initialStatus: 'ACTIVE',
      });
      expect(await validate(dto)).toHaveLength(0);
    });

    it('normalizes empty email and phone strings to undefined', async () => {
      const dto = plainToInstance(CreateUserDto, {
        username: 'owner_baru',
        email: '',
        phone: '',
        password: 'Password123!',
        role: 'OWNER',
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.email).toBeUndefined();
      expect(dto.phone).toBeUndefined();
    });

    it('rejects invalid role or short password', async () => {
      const dto = plainToInstance(CreateUserDto, {
        username: 'ab',
        password: '123',
        role: 'SUPER_ADMIN',
      });
      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('UsersService', () => {
    it('lists users without exposing passwordHash', async () => {
      const prisma = {
        user: {
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'u-1',
              username: 'admin1',
              email: 'a@b.com',
              phone: '+628111111111',
              passwordHash: 'secret-hash',
              role: { code: 'ADMIN' },
              status: 'ACTIVE',
              createdBy: null,
              createdAt: new Date('2026-01-01T00:00:00Z'),
              lastLoginAt: null,
              driver: null,
            },
          ]),
        },
      };
      const service = new UsersService(prisma as any, {} as any);

      const res = await service.listUsers();
      expect(res.users).toHaveLength(1);
      expect(res.users[0]).toEqual({
        id: 'u-1',
        username: 'admin1',
        email: 'a@b.com',
        phone: '+628111111111',
        role: 'ADMIN',
        status: 'ACTIVE',
        createdBy: null,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        lastLoginAt: null,
        driver: null,
      });
      expect((res.users[0] as any).passwordHash).toBeUndefined();
    });

    it('creates a DRIVER user with generated phone, Driver profile, and USER_CREATED audit log', async () => {
      const tx = {
        user: {
          create: jest.fn().mockImplementation(async ({ data }: any) => ({
            id: 'u-drv-1',
            username: data.username,
            email: data.email,
            phone: data.phone,
            status: data.status,
            createdBy: data.createdBy,
            createdAt: new Date(),
            lastLoginAt: null,
            role: { code: 'DRIVER' },
          })),
        },
        driver: {
          create: jest.fn().mockImplementation(async ({ data }: any) => ({
            id: 'drv-1',
            ...data,
          })),
        },
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        user: { findFirst: jest.fn().mockResolvedValue(null) },
        role: { findUnique: jest.fn().mockResolvedValue({ id: 'role-drv', code: 'DRIVER' }) },
        $transaction: jest.fn((cb: any) => cb(tx)),
      };
      const service = new UsersService(prisma as any, {} as any);

      const created = await service.createUser(
        {
          username: 'driver_test',
          password: 'Password123!',
          role: 'DRIVER',
        },
        'admin-1',
      );

      expect(created.phone).toMatch(/^\+62800\d{10}$/);
      expect(created.role).toBe('DRIVER');
      expect(created.driver).toMatchObject({
        userId: 'u-drv-1',
        displayName: 'driver_test',
        phone: created.phone,
        operationalStatus: 'AVAILABLE',
      });
      expect(tx.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorUserId: 'admin-1',
          action: 'USER_CREATED',
          entityType: 'USER',
          entityId: 'u-drv-1',
        }),
      });
    });

    it('revokes all active sessions, sets Redis revocation, publishes USER_REVOKED, and logs SESSION_REVOKED', async () => {
      const prisma = {
        user: { findUnique: jest.fn().mockResolvedValue({ id: 'u-1' }) },
        session: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
        auditLog: { create: jest.fn() },
      };
      const redis = {
        setRevocation: jest.fn(),
        publish: jest.fn(),
      };
      const service = new UsersService(prisma as any, redis as any);

      const res = await service.revokeUserSessions('u-1', 'admin-1');

      expect(res).toEqual({ revoked: true, userId: 'u-1', revokedCount: 2 });
      expect(prisma.session.updateMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', isRevoked: false },
        data: { isRevoked: true },
      });
      expect(redis.setRevocation).toHaveBeenCalledWith('revoked:user:u-1', 900);
      expect(redis.publish).toHaveBeenCalledWith(
        'security:revocation',
        expect.stringContaining('"type":"USER_REVOKED"'),
      );
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          actorUserId: 'admin-1',
          action: 'SESSION_REVOKED',
          entityType: 'USER',
          entityId: 'u-1',
        }),
      });
    });

    it('throws NotFoundException when revoking sessions for unknown user', async () => {
      const prisma = { user: { findUnique: jest.fn().mockResolvedValue(null) } };
      const service = new UsersService(prisma as any, {} as any);

      await expect(service.revokeUserSessions('missing', 'admin-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});
