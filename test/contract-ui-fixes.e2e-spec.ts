import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { TransformInterceptor } from '../src/common/interceptors/transform.interceptor';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { hashPassword } from '../src/common/utils/password.util';

describe('Contract & UI Fixes Integration (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  let adminUser: any;
  let adminToken: string;
  let ownerUser: any;
  let ownerToken: string;
  let driverUserA: any;
  let driverEntityA: any;
  let driverTokenA: string;
  let driverUserB: any;
  let driverEntityB: any;
  let driverTokenB: string;

  const createdUserIds: string[] = [];
  const createdVehicleIds: string[] = [];
  const createdDeliveryIds: string[] = [];
  const createdEmergencyIds: string[] = [];

  const secretKey = 'test_secret_with_minimum_32_characters_length_here';
  const issuer = 'dms-api';
  const audience = 'dms-clients';

  let phoneSeq = 0;
  const uniquePhone = (prefix: string) =>
    `${prefix}${Date.now().toString().slice(-5)}${++phoneSeq % 10}${Math.floor(100 + Math.random() * 900)}`;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: false },
      }),
    );
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();

    prisma = app.get(PrismaService);

    const permManage = await prisma.permission.upsert({
      where: { code: 'user:manage' },
      update: {},
      create: { code: 'user:manage', description: 'Manage users' },
    });
    const adminRole = await prisma.role.upsert({
      where: { code: 'ADMIN' },
      update: {},
      create: { code: 'ADMIN', name: 'Administrator' },
    });
    const ownerRole = await prisma.role.upsert({
      where: { code: 'OWNER' },
      update: {},
      create: { code: 'OWNER', name: 'Owner' },
    });
    const driverRole = await prisma.role.upsert({
      where: { code: 'DRIVER' },
      update: {},
      create: { code: 'DRIVER', name: 'Driver' },
    });

    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: adminRole.id, permissionId: permManage.id } },
      update: {},
      create: { roleId: adminRole.id, permissionId: permManage.id },
    });

    const makeActor = async (prefix: string, roleId: string, roleCode: string) => {
      const user = await prisma.user.create({
        data: {
          username: `${prefix}_${Date.now()}_${Math.floor(Math.random() * 10000)}`,
          phone: uniquePhone('+62851'),
          passwordHash: await hashPassword('Password123!'),
          roleId,
          status: 'ACTIVE',
        },
      });
      createdUserIds.push(user.id);
      const device = await prisma.device.create({
        data: { userId: user.id, deviceIdentifier: `${prefix}-${Date.now()}`, platform: 'WEB', appVersion: '1.0.0' },
      });
      const session = await prisma.session.create({
        data: {
          userId: user.id,
          deviceId: device.id,
          refreshTokenHash: `h_${prefix}_${uuidv4()}`,
          tokenFamily: uuidv4(),
          expiresAt: new Date(Date.now() + 86400000),
        },
      });
      const token = jwt.sign(
        { sub: user.id, role: roleCode, deviceId: device.id, sessionId: session.id, type: 'ACCESS_TOKEN' },
        secretKey,
        { algorithm: 'HS256', expiresIn: '15m', issuer, audience, header: { alg: 'HS256', typ: 'JWT', kid: 'dms-2026-q3' } },
      );
      return { user, token };
    };

    ({ user: adminUser, token: adminToken } = await makeActor('cui_adm', adminRole.id, 'ADMIN'));
    ({ user: ownerUser, token: ownerToken } = await makeActor('cui_own', ownerRole.id, 'OWNER'));
    ({ user: driverUserA, token: driverTokenA } = await makeActor('cui_drva', driverRole.id, 'DRIVER'));
    ({ user: driverUserB, token: driverTokenB } = await makeActor('cui_drvb', driverRole.id, 'DRIVER'));

    driverEntityA = await prisma.driver.create({
      data: {
        userId: driverUserA.id,
        employeeCode: `EMP-CUI-A-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        displayName: 'CUI Driver A',
        phone: driverUserA.phone,
        operationalStatus: 'AVAILABLE',
      },
    });
    driverEntityB = await prisma.driver.create({
      data: {
        userId: driverUserB.id,
        employeeCode: `EMP-CUI-B-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        displayName: 'CUI Driver B',
        phone: driverUserB.phone,
        operationalStatus: 'AVAILABLE',
      },
    });
  });

  afterAll(async () => {
    if (createdEmergencyIds.length > 0) {
      await prisma.emergency.deleteMany({ where: { id: { in: createdEmergencyIds } } });
    }
    if (createdDeliveryIds.length > 0) {
      await prisma.deliveryEvent.deleteMany({ where: { deliveryId: { in: createdDeliveryIds } } });
      await prisma.deliveryStop.deleteMany({ where: { deliveryId: { in: createdDeliveryIds } } });
      await prisma.deliveryItem.deleteMany({ where: { deliveryId: { in: createdDeliveryIds } } });
      await prisma.delivery.deleteMany({ where: { id: { in: createdDeliveryIds } } });
    }
    if (createdVehicleIds.length > 0) {
      await prisma.vehicleAssignment.deleteMany({ where: { vehicleId: { in: createdVehicleIds } } });
      await prisma.driver.updateMany({
        where: { activeVehicleId: { in: createdVehicleIds } },
        data: { activeVehicleId: null },
      });
      await prisma.vehicle.deleteMany({ where: { id: { in: createdVehicleIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.driver.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.device.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await app.close();
  });

  it('supports vehicle CRUD, alias mapping, assignment switching, and decommission', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/v1/vehicles')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        plateNumber: `B ${Date.now().toString().slice(-4)} CUI`,
        vehicleType: 'BOX_CDE',
        capacityWeightKg: 2500,
        capacityVolumeM3: null,
        status: 'AVAILABLE',
        assignedDriverId: driverEntityA.id,
        notes: 'Box truck',
      })
      .expect(HttpStatus.CREATED);

    const vehicleId = createRes.body.data.id;
    createdVehicleIds.push(vehicleId);
    expect(createRes.body.data.vehicleType).toBe('TRUCK_SMALL');
    expect(createRes.body.data.status).toBe('IN_USE');
    expect(createRes.body.data.assignedDriverId).toBe(driverEntityA.id);

    const listRes = await request(app.getHttpServer())
      .get('/v1/vehicles')
      .set('Authorization', `Bearer ${ownerToken}`)
      .expect(HttpStatus.OK);
    expect(listRes.body.data.vehicles.some((v: any) => v.id === vehicleId)).toBe(true);

    const reassignRes = await request(app.getHttpServer())
      .post(`/v1/vehicles/${vehicleId}/assign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ driverId: driverEntityB.id })
      .expect(HttpStatus.OK);
    expect(reassignRes.body.data.assignedDriverId).toBe(driverEntityB.id);

    const unassignRes = await request(app.getHttpServer())
      .post(`/v1/vehicles/${vehicleId}/assign`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ driverId: '' })
      .expect(HttpStatus.OK);
    expect(unassignRes.body.data.status).toBe('AVAILABLE');
    expect(unassignRes.body.data.assignedDriverId).toBeNull();

    const patchRes = await request(app.getHttpServer())
      .patch(`/v1/vehicles/${vehicleId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ vehicleType: 'WINGBOX_CDD', notes: 'Upgraded' })
      .expect(HttpStatus.OK);
    expect(patchRes.body.data.vehicleType).toBe('TRUCK_LARGE');

    const delRes = await request(app.getHttpServer())
      .delete(`/v1/vehicles/${vehicleId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(HttpStatus.OK);
    expect(delRes.body.data.status).toBe('DECOMMISSIONED');
    expect(delRes.body.data.rawStatus).toBe('INACTIVE');
  });

  it('supports delivery extra DTO fields, assign notes, and POST /v1/deliveries/:id/fail', async () => {
    const vehRes = await request(app.getHttpServer())
      .post('/v1/vehicles')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        plateNumber: `B ${Date.now().toString().slice(-4)} DLV`,
        vehicleType: 'PICKUP',
        capacityWeightKg: 1200,
      })
      .expect(HttpStatus.CREATED);
    createdVehicleIds.push(vehRes.body.data.id);

    const createRes = await request(app.getHttpServer())
      .post('/v1/deliveries')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        deliveryCode: `DEL-CUI-${Date.now()}`,
        customerName: 'Toko Jaya',
        notes: 'Deliver before noon',
        items: [{ itemCode: 'I-1', itemName: 'Box', quantity: 1, unit: 'BOX' }],
        stops: [
          {
            sequence: 1,
            destinationName: 'Stop 1',
            address: 'Jl. Sudirman',
            latitude: -6.2,
            longitude: 106.8,
            contactPerson: 'Andi',
            contactPhone: '+628123456789',
          },
        ],
      })
      .expect(HttpStatus.CREATED);

    const deliveryId = createRes.body.data.id;
    createdDeliveryIds.push(deliveryId);

    await request(app.getHttpServer())
      .post(`/v1/deliveries/${deliveryId}/assign`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ driverId: driverEntityA.id, vehicleId: vehRes.body.data.id, notes: 'Priority' })
      .expect(HttpStatus.OK);

    await request(app.getHttpServer())
      .post(`/v1/deliveries/${deliveryId}/fail`)
      .set('Authorization', `Bearer ${driverTokenA}`)
      .send({ reason: 'Driver cannot override' })
      .expect(HttpStatus.FORBIDDEN);

    const failRes = await request(app.getHttpServer())
      .post(`/v1/deliveries/${deliveryId}/fail`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reason: 'Customer cancelled order' })
      .expect(HttpStatus.OK);
    expect(failRes.body.data.status).toBe('FAILED');
  });

  it('allows driver to resolve own emergency and blocks cross-driver or ACKNOWLEDGED updates', async () => {
    const trigRes = await request(app.getHttpServer())
      .post('/v1/me/emergencies')
      .set('Authorization', `Bearer ${driverTokenA}`)
      .send({ latitude: -6.2, longitude: 106.8, emergencyType: 'OTHER', note: 'Test SOS' })
      .expect(HttpStatus.CREATED);
    const emergencyId = trigRes.body.data.id;
    createdEmergencyIds.push(emergencyId);

    await request(app.getHttpServer())
      .patch(`/v1/emergencies/${emergencyId}/status`)
      .set('Authorization', `Bearer ${driverTokenB}`)
      .send({ status: 'RESOLVED' })
      .expect(HttpStatus.FORBIDDEN);

    await request(app.getHttpServer())
      .patch(`/v1/emergencies/${emergencyId}/status`)
      .set('Authorization', `Bearer ${driverTokenA}`)
      .send({ status: 'ACKNOWLEDGED' })
      .expect(HttpStatus.FORBIDDEN);

    const resolveRes = await request(app.getHttpServer())
      .patch(`/v1/emergencies/${emergencyId}/status`)
      .set('Authorization', `Bearer ${driverTokenA}`)
      .send({ status: 'FALSE_ALARM', note: 'False trigger' })
      .expect(HttpStatus.OK);
    expect(resolveRes.body.data.status).toBe('FALSE_ALARM');
  });

  it('supports admin user listing, creation with auto driver profile, and session revocation', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        username: `cui_newdrv_${Date.now()}`,
        password: 'Password123!',
        role: 'DRIVER',
        initialStatus: 'ACTIVE',
      })
      .expect(HttpStatus.CREATED);

    const newUserId = createRes.body.data.id;
    createdUserIds.push(newUserId);
    expect(createRes.body.data.driver).toBeDefined();
    expect(createRes.body.data.driver.operationalStatus).toBe('AVAILABLE');

    const listRes = await request(app.getHttpServer())
      .get('/v1/users')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(HttpStatus.OK);
    expect(listRes.body.data.users.some((u: any) => u.id === newUserId)).toBe(true);

    const loginRes = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ username: createRes.body.data.username, password: 'Password123!' })
      .expect(HttpStatus.CREATED);
    const newUserToken = loginRes.body.data.accessToken;

    await request(app.getHttpServer())
      .post(`/v1/users/${newUserId}/revoke-sessions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(HttpStatus.OK);

    await request(app.getHttpServer())
      .get('/v1/users/me')
      .set('Authorization', `Bearer ${newUserToken}`)
      .expect(HttpStatus.UNAUTHORIZED);
  });
});
