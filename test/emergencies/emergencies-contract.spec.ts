import { ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateEmergencyStatusDto } from '../../src/modules/emergencies/dto/update-emergency-status.dto';
import { EmergenciesService } from '../../src/modules/emergencies/emergencies.service';

describe('Emergencies Contract & Driver Self-Resolution', () => {
  it('accepts optional note on UpdateEmergencyStatusDto', async () => {
    const dto = plainToInstance(UpdateEmergencyStatusDto, {
      status: 'FALSE_ALARM',
      note: 'Pressed SOS accidentally',
    });
    expect(await validate(dto)).toHaveLength(0);
  });

  it('allows a driver to resolve their own emergency and stores note in AuditLog.afterJson', async () => {
    const tx = {
      emergency: {
        update: jest.fn().mockResolvedValue({ id: 'emg-1', status: 'FALSE_ALARM' }),
      },
      delivery: { findFirst: jest.fn().mockResolvedValue(null) },
      driver: { update: jest.fn() },
      auditLog: { create: jest.fn() },
    };
    const prisma = {
      emergency: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emg-1',
          driverId: 'drv-1',
          status: 'TRIGGERED',
          driver: { id: 'drv-1' },
        }),
      },
      $transaction: jest.fn((cb: any) => cb(tx)),
    };
    const service = new EmergenciesService(prisma as any);

    const res = await service.updateEmergencyStatus(
      'emg-1',
      { status: 'FALSE_ALARM', note: 'Accidental tap' },
      { userId: 'user-drv-1', role: 'DRIVER', driverId: 'drv-1' },
    );

    expect(res.status).toBe('FALSE_ALARM');
    expect(tx.driver.update).toHaveBeenCalledWith({
      where: { id: 'drv-1' },
      data: { operationalStatus: 'AVAILABLE' },
    });
    expect(tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorUserId: 'user-drv-1',
        action: 'EMERGENCY_FALSE_ALARM',
        afterJson: { note: 'Accidental tap' },
      }),
    });
  });

  it('rejects a driver updating another driver emergency with RESOURCE_FORBIDDEN', async () => {
    const prisma = {
      emergency: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emg-1',
          driverId: 'drv-2',
          status: 'TRIGGERED',
          driver: { id: 'drv-2' },
        }),
      },
    };
    const service = new EmergenciesService(prisma as any);

    await expect(
      service.updateEmergencyStatus(
        'emg-1',
        { status: 'RESOLVED' },
        { userId: 'user-drv-1', role: 'DRIVER', driverId: 'drv-1' },
      ),
    ).rejects.toMatchObject({ response: { code: 'RESOURCE_FORBIDDEN' } });
  });

  it('rejects a driver attempting to set status to ACKNOWLEDGED', async () => {
    const prisma = {
      emergency: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'emg-1',
          driverId: 'drv-1',
          status: 'TRIGGERED',
          driver: { id: 'drv-1' },
        }),
      },
    };
    const service = new EmergenciesService(prisma as any);

    await expect(
      service.updateEmergencyStatus(
        'emg-1',
        { status: 'ACKNOWLEDGED' },
        { userId: 'user-drv-1', role: 'DRIVER', driverId: 'drv-1' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns null from getActiveEmergency when driver has no active emergency', async () => {
    const prisma = {
      emergency: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    const service = new EmergenciesService(prisma as any);

    await expect(service.getActiveEmergency('drv-1')).resolves.toBeNull();
  });
});
