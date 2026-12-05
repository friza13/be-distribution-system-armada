import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, HttpStatus, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'fs';
import * as path from 'path';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/common/filters/global-exception.filter';
import { TransformInterceptor } from '../src/common/interceptors/transform.interceptor';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { hashPassword } from '../src/common/utils/password.util';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sharp = require('sharp');

describe('FE Handoff Enhancements (E2E)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  let org: any;
  let ownerA: any;
  let ownerAToken: string;
  let ownerB: any;
  let ownerBToken: string;
  let driverUser: any;
  let driverEntity: any;
  let driverToken: string;
  let vehicleEntity: any;

  const createdUserIds: string[] = [];
  const createdDeliveryIds: string[] = [];
  const createdFileIds: string[] = [];
  const createdEmergencyIds: string[] = [];

  const secretKey = 'test_secret_with_minimum_32_characters_length_here';
  const issuer = 'dms-api';
  const audience = 'dms-clients';

  let seq = 0;
  const uniqueSuffix = () =>
    `${Date.now().toString().slice(-5)}${++seq % 10}${Math.floor(100 + Math.random() * 900)}`;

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
      }),
    );
    app.useGlobalFilters(new GlobalExceptionFilter());
    app.useGlobalInterceptors(new TransformInterceptor());
    await app.init();

    prisma = app.get(PrismaService);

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

    org = await prisma.organization.create({
      data: {
        code: `ORG-FE-${uniqueSuffix()}`,
        name: 'FE Handoff Org',
      },
    });

    const makeUser = async (prefix: string, roleId: string, roleCode: string) => {
      const user = await prisma.user.create({
        data: {
          username: `${prefix}_${uniqueSuffix()}`,
          phone: `+62852${uniqueSuffix()}`,
          passwordHash: await hashPassword('Password123!'),
          roleId,
          organizationId: org.id,
          status: 'ACTIVE',
        },
      });
      createdUserIds.push(user.id);
      const device = await prisma.device.create({
        data: {
          userId: user.id,
          deviceIdentifier: `${prefix}-dev-${uniqueSuffix()}`,
          platform: 'ANDROID',
          appVersion: '1.0.0',
        },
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

    ({ user: ownerA, token: ownerAToken } = await makeUser('fe_owna', ownerRole.id, 'OWNER'));
    ({ user: ownerB, token: ownerBToken } = await makeUser('fe_ownb', ownerRole.id, 'OWNER'));
    ({ user: driverUser, token: driverToken } = await makeUser('fe_drv', driverRole.id, 'DRIVER'));

    vehicleEntity = await prisma.vehicle.create({
      data: {
        organizationId: org.id,
        plateNumber: `B ${uniqueSuffix().slice(-4)} FE`,
        vehicleType: 'TRUCK_SMALL',
        capacityWeightKg: 2500,
      },
    });

    driverEntity = await prisma.driver.create({
      data: {
        userId: driverUser.id,
        organizationId: org.id,
        employeeCode: `EMP-FE-${uniqueSuffix()}`,
        displayName: 'FE Handoff Driver',
        phone: driverUser.phone,
        activeVehicleId: vehicleEntity.id,
        operationalStatus: 'AVAILABLE',
      },
    });

    await prisma.vehicleAssignment.create({
      data: {
        driverId: driverEntity.id,
        vehicleId: vehicleEntity.id,
        status: 'ACTIVE',
      },
    });
  });

  afterAll(async () => {
    if (createdEmergencyIds.length > 0) {
      await prisma.emergency.deleteMany({ where: { id: { in: createdEmergencyIds } } });
    }
    if (createdDeliveryIds.length > 0) {
      await prisma.proofOfDelivery.deleteMany({
        where: { deliveryStop: { deliveryId: { in: createdDeliveryIds } } },
      });
      await prisma.deliveryEvent.deleteMany({ where: { deliveryId: { in: createdDeliveryIds } } });
      await prisma.deliveryStop.deleteMany({ where: { deliveryId: { in: createdDeliveryIds } } });
      await prisma.deliveryItem.deleteMany({ where: { deliveryId: { in: createdDeliveryIds } } });
      await prisma.delivery.deleteMany({ where: { id: { in: createdDeliveryIds } } });
    }
    if (createdFileIds.length > 0) {
      const files = await prisma.fileRecord.findMany({ where: { id: { in: createdFileIds } } });
      await prisma.fileRecord.deleteMany({ where: { id: { in: createdFileIds } } });
      for (const f of files) {
        const filePath = path.resolve(process.cwd(), 'storage', 'private', f.objectKey);
        await fs.promises.unlink(filePath).catch(() => {});
      }
    }
    if (driverEntity) {
      await prisma.vehicleAssignment.deleteMany({ where: { driverId: driverEntity.id } });
      await prisma.driver.update({ where: { id: driverEntity.id }, data: { activeVehicleId: null } });
    }
    if (vehicleEntity) {
      await prisma.vehicle.deleteMany({ where: { id: vehicleEntity.id } });
    }
    if (createdUserIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { actorUserId: { in: createdUserIds } } });
      await prisma.driver.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.device.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (org) {
      await prisma.organization.deleteMany({ where: { id: org.id } });
    }
    await app.close();
  });

  it('returns driver plateNumber and vehicle in /auth/login, /auth/refresh, /users/me, and capacity in /fleet/locations', async () => {
    const loginRes = await request(app.getHttpServer())
      .post('/v1/auth/login')
      .send({ username: driverUser.username, password: 'Password123!', clientType: 'MOBILE' })
      .expect(HttpStatus.CREATED);

    expect(loginRes.body.data.user.driver).toMatchObject({
      id: driverEntity.id,
      plateNumber: vehicleEntity.plateNumber,
      vehicle: {
        id: vehicleEntity.id,
        plateNumber: vehicleEntity.plateNumber,
        vehicleType: 'TRUCK_SMALL',
        capacityWeightKg: 2500,
      },
    });

    const freshDriverToken = loginRes.body.data.accessToken;
    const refreshToken = loginRes.body.data.refreshToken;

    const meRes = await request(app.getHttpServer())
      .get('/v1/users/me')
      .set('Authorization', `Bearer ${freshDriverToken}`)
      .expect(HttpStatus.OK);

    expect(meRes.body.data.driver).toMatchObject({
      id: driverEntity.id,
      plateNumber: vehicleEntity.plateNumber,
      vehicle: {
        id: vehicleEntity.id,
        plateNumber: vehicleEntity.plateNumber,
        vehicleType: 'TRUCK_SMALL',
        capacityWeightKg: 2500,
      },
    });

    const refreshRes = await request(app.getHttpServer())
      .post('/v1/auth/refresh')
      .send({ refreshToken })
      .expect(HttpStatus.CREATED);

    expect(refreshRes.body.data.user.driver).toMatchObject({
      id: driverEntity.id,
      plateNumber: vehicleEntity.plateNumber,
      vehicle: {
        id: vehicleEntity.id,
        plateNumber: vehicleEntity.plateNumber,
        vehicleType: 'TRUCK_SMALL',
        capacityWeightKg: 2500,
      },
    });

    // Update driverToken to the newly issued active session token
    driverToken = refreshRes.body.data.accessToken;

    const fleetRes = await request(app.getHttpServer())
      .get('/v1/fleet/locations')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .expect(HttpStatus.OK);

    const drvLoc = fleetRes.body.data.drivers.find((d: any) => d.driverId === driverEntity.id);
    expect(drvLoc).toMatchObject({
      driverId: driverEntity.id,
      plateNumber: vehicleEntity.plateNumber,
      vehicleCapacityKg: 2500,
      capacityWeightKg: 2500,
    });
  });

  it('formats deliveries with metadata, nested stop pod + URLs, org visibility, and syncs driver operationalStatus', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/v1/deliveries')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        deliveryCode: `DEL-FE-${uniqueSuffix()}`,
        customerName: 'PT Pelanggan Utama',
        notes: 'Prioritas pagi',
        items: [
          { itemCode: 'ITM-1', itemName: 'Kardus A', quantity: 2, unit: 'BOX', weightKg: 3.5 },
          { itemCode: 'ITM-2', itemName: 'Kardus B', quantity: 3, unit: 'BOX', weightKg: 1.2 },
        ],
        stops: [
          { sequence: 1, destinationName: 'Toko Satu', address: 'Jl. Satu', latitude: -6.2, longitude: 106.8 },
          { sequence: 2, destinationName: 'Toko Dua', address: 'Jl. Dua', latitude: -6.21, longitude: 106.81 },
        ],
      })
      .expect(HttpStatus.CREATED);

    const deliveryId = createRes.body.data.id;
    createdDeliveryIds.push(deliveryId);
    expect(createRes.body.data.organizationId).toBe(org.id);

    // Same-org Owner B can view the delivery
    const orgListRes = await request(app.getHttpServer())
      .get('/v1/deliveries')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .expect(HttpStatus.OK);
    const listed = orgListRes.body.data.find((d: any) => d.id === deliveryId);
    expect(listed).toMatchObject({
      id: deliveryId,
      totalItems: 5,
      totalWeightKg: 10.6,
      customerName: 'PT Pelanggan Utama',
      clientName: 'PT Pelanggan Utama',
      notes: 'Prioritas pagi',
    });
    expect(listed.stops[0].pod).toBeNull();
    expect(listed.stops[1].pod).toBeNull();

    // Assign, accept, start -> driver becomes ON_DELIVERY
    await request(app.getHttpServer())
      .post(`/v1/deliveries/${deliveryId}/assign`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ driverId: driverEntity.id, vehicleId: vehicleEntity.id })
      .expect(HttpStatus.OK);

    await request(app.getHttpServer())
      .post(`/v1/deliveries/${deliveryId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);

    await request(app.getHttpServer())
      .post(`/v1/deliveries/${deliveryId}/start`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);

    let drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('ON_DELIVERY');

    // Upload photo & signature
    const photoBuf = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .jpeg()
      .toBuffer();
    const sigBuf = await sharp({
      create: { width: 100, height: 50, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();

    const photoUpload = await request(app.getHttpServer())
      .post('/v1/files/upload')
      .set('Authorization', `Bearer ${driverToken}`)
      .attach('file', photoBuf, { filename: 'photo.jpg', contentType: 'image/jpeg' })
      .expect(HttpStatus.CREATED);
    const photoFileId = photoUpload.body.data.fileId;
    createdFileIds.push(photoFileId);

    const sigUpload = await request(app.getHttpServer())
      .post('/v1/files/upload')
      .set('Authorization', `Bearer ${driverToken}`)
      .field('category', 'signature')
      .attach('file', sigBuf, { filename: 'sig.png', contentType: 'image/png' })
      .expect(HttpStatus.CREATED);
    const signatureFileId = sigUpload.body.data.fileId;
    createdFileIds.push(signatureFileId);

    const stop1Id = listed.stops[0].id;
    const stop2Id = listed.stops[1].id;

    // Depart -> Arrive -> Submit POD on stop 1
    await request(app.getHttpServer())
      .post(`/v1/me/stops/${stop1Id}/depart`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);
    await request(app.getHttpServer())
      .post(`/v1/me/stops/${stop1Id}/arrive`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);
    await request(app.getHttpServer())
      .post(`/v1/me/stops/${stop1Id}/pod`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({
        receiverName: 'Pak Budi',
        photoFileId,
        signatureFileId,
        notes: 'Diterima lengkap',
      })
      .expect(HttpStatus.CREATED);

    // Verify GET /v1/deliveries/:id has nested pod on stop 1 and null on stop 2
    const detailRes = await request(app.getHttpServer())
      .get(`/v1/deliveries/${deliveryId}`)
      .set('Authorization', `Bearer ${ownerBToken}`)
      .expect(HttpStatus.OK);

    expect(detailRes.body.data.stops[0].pod).toMatchObject({
      receiverName: 'Pak Budi',
      photoFileId,
      signatureFileId,
      photoUrl: `/v1/files/${photoFileId}/download`,
      signatureUrl: `/v1/files/${signatureFileId}/download`,
      notes: 'Diterima lengkap',
    });
    expect(detailRes.body.data.stops[0].pod.podId).toBeDefined();
    expect(detailRes.body.data.stops[0].pod.submittedAt).toBeDefined();
    expect(detailRes.body.data.stops[0].pod.completedAt).toBeDefined();
    expect(detailRes.body.data.stops[1].pod).toBeNull();

    // Verify GET /v1/deliveries/:id/pod includes photoUrl and signatureUrl
    const podRes = await request(app.getHttpServer())
      .get(`/v1/deliveries/${deliveryId}/pod`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .expect(HttpStatus.OK);
    expect(podRes.body.data.pods[0]).toMatchObject({
      photoUrl: `/v1/files/${photoFileId}/download`,
      signatureUrl: `/v1/files/${signatureFileId}/download`,
    });

    // Skip stop 2 -> auto-completes delivery -> driver reverts to AVAILABLE
    await request(app.getHttpServer())
      .post(`/v1/me/stops/${stop2Id}/skip`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ reason: 'Closed' })
      .expect(HttpStatus.OK);

    drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('AVAILABLE');
  });

  it('keeps ON_DELIVERY while another EN_ROUTE delivery exists and reverts to AVAILABLE when last one is cancelled/failed', async () => {
    const createAndStart = async (code: string) => {
      const res = await request(app.getHttpServer())
        .post('/v1/deliveries')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({
          deliveryCode: code,
          items: [{ itemCode: 'I-1', itemName: 'Box', quantity: 1, unit: 'BOX' }],
          stops: [{ sequence: 1, destinationName: 'Fallback Dest', address: 'Addr', latitude: -6.2, longitude: 106.8 }],
        })
        .expect(HttpStatus.CREATED);
      const id = res.body.data.id;
      createdDeliveryIds.push(id);

      await request(app.getHttpServer())
        .post(`/v1/deliveries/${id}/assign`)
        .set('Authorization', `Bearer ${ownerAToken}`)
        .send({ driverId: driverEntity.id, vehicleId: vehicleEntity.id })
        .expect(HttpStatus.OK);
      await request(app.getHttpServer())
        .post(`/v1/deliveries/${id}/accept`)
        .set('Authorization', `Bearer ${driverToken}`)
        .expect(HttpStatus.OK);
      await request(app.getHttpServer())
        .post(`/v1/deliveries/${id}/start`)
        .set('Authorization', `Bearer ${driverToken}`)
        .expect(HttpStatus.OK);
      return id;
    };

    const del1 = await createAndStart(`DEL-MULTI-1-${uniqueSuffix()}`);
    const del2 = await createAndStart(`DEL-MULTI-2-${uniqueSuffix()}`);

    // Verify clientName fallback when customerName was omitted
    const del1Detail = await request(app.getHttpServer())
      .get(`/v1/deliveries/${del1}`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .expect(HttpStatus.OK);
    expect(del1Detail.body.data.customerName).toBeNull();
    expect(del1Detail.body.data.clientName).toBe('Fallback Dest');

    // Cancel del1 -> del2 is still EN_ROUTE -> driver stays ON_DELIVERY
    await request(app.getHttpServer())
      .post(`/v1/deliveries/${del1}/cancel`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ reason: 'Cancel first' })
      .expect(HttpStatus.OK);

    let drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('ON_DELIVERY');

    // Fail del2 -> no EN_ROUTE left -> driver reverts to AVAILABLE
    await request(app.getHttpServer())
      .post(`/v1/deliveries/${del2}/fail`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ reason: 'Fail second' })
      .expect(HttpStatus.OK);

    drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('AVAILABLE');
  });

  it('syncs AVAILABLE -> ON_DELIVERY on departToStop and never overwrites EMERGENCY status', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/v1/deliveries')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        deliveryCode: `DEL-EMG-SYNC-${uniqueSuffix()}`,
        items: [{ itemCode: 'I-1', itemName: 'Box', quantity: 1, unit: 'BOX' }],
        stops: [
          { sequence: 1, destinationName: 'Stop 1', address: 'Addr 1', latitude: -6.2, longitude: 106.8 },
          { sequence: 2, destinationName: 'Stop 2', address: 'Addr 2', latitude: -6.21, longitude: 106.81 },
        ],
      })
      .expect(HttpStatus.CREATED);
    const delId = createRes.body.data.id;
    createdDeliveryIds.push(delId);

    await request(app.getHttpServer())
      .post(`/v1/deliveries/${delId}/assign`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ driverId: driverEntity.id, vehicleId: vehicleEntity.id })
      .expect(HttpStatus.OK);
    await request(app.getHttpServer())
      .post(`/v1/deliveries/${delId}/accept`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);
    await request(app.getHttpServer())
      .post(`/v1/deliveries/${delId}/start`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);

    const stops = await prisma.deliveryStop.findMany({
      where: { deliveryId: delId },
      orderBy: { sequence: 'asc' },
    });

    // Simulate driver currently AVAILABLE while delivery is EN_ROUTE -> departToStop sets ON_DELIVERY
    await prisma.driver.update({
      where: { id: driverEntity.id },
      data: { operationalStatus: 'AVAILABLE' },
    });
    await request(app.getHttpServer())
      .post(`/v1/me/stops/${stops[0].id}/depart`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);

    let drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('ON_DELIVERY');

    // Trigger EMERGENCY -> departToStop and cancelDelivery must NOT overwrite EMERGENCY
    const emgRes = await request(app.getHttpServer())
      .post('/v1/me/emergencies')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ latitude: -6.2, longitude: 106.8, emergencyType: 'OTHER', note: 'SOS active' })
      .expect(HttpStatus.CREATED);
    createdEmergencyIds.push(emgRes.body.data.id);

    await request(app.getHttpServer())
      .post(`/v1/me/stops/${stops[1].id}/depart`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(HttpStatus.OK);

    drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('EMERGENCY');

    await request(app.getHttpServer())
      .post(`/v1/deliveries/${delId}/cancel`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ reason: 'Cancel during emergency' })
      .expect(HttpStatus.OK);

    drv = await prisma.driver.findUnique({ where: { id: driverEntity.id } });
    expect(drv?.operationalStatus).toBe('EMERGENCY');
  });
});
