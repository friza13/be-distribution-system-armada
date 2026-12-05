import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsIn,
  IsNumber,
  IsUUID,
  Min,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';

export const VEHICLE_TYPE_INPUTS = [
  'MOTORCYCLE',
  'VAN',
  'TRUCK_SMALL',
  'TRUCK_LARGE',
  'MOTOR',
  'PICKUP',
  'BOX_CDE',
  'WINGBOX_CDD',
] as const;

export const VEHICLE_STATUS_INPUTS = [
  'ACTIVE',
  'MAINTENANCE',
  'INACTIVE',
  'AVAILABLE',
  'IN_USE',
  'DECOMMISSIONED',
] as const;

export type VehicleTypeInput = (typeof VEHICLE_TYPE_INPUTS)[number];
export type VehicleStatusInput = (typeof VEHICLE_STATUS_INPUTS)[number];

const toOptionalNumber = ({ value }: { value: unknown }) => {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return value.trim() === '' ? null : Number(value);
  return value;
};

const toRequiredNumber = ({ value }: { value: unknown }) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
};

export class CreateVehicleDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  plateNumber: string;

  @IsString()
  @IsNotEmpty()
  @IsIn(VEHICLE_TYPE_INPUTS)
  vehicleType: VehicleTypeInput;

  @Transform(toRequiredNumber)
  @IsNumber()
  @Min(0)
  capacityWeightKg: number;

  @IsOptional()
  @Transform(toOptionalNumber)
  @IsNumber()
  @Min(0)
  capacityVolumeM3?: number | null;

  @IsOptional()
  @IsIn(VEHICLE_STATUS_INPUTS)
  status?: VehicleStatusInput;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? null : value))
  @IsUUID('4')
  assignedDriverId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class UpdateVehicleDto {
  @ValidateIf((o) => o.plateNumber !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  plateNumber?: string;

  @ValidateIf((o) => o.vehicleType !== undefined)
  @IsString()
  @IsIn(VEHICLE_TYPE_INPUTS)
  vehicleType?: VehicleTypeInput;

  @ValidateIf((o) => o.capacityWeightKg !== undefined)
  @Transform(toRequiredNumber)
  @IsNumber()
  @Min(0)
  capacityWeightKg?: number;

  @IsOptional()
  @Transform(toOptionalNumber)
  @IsNumber()
  @Min(0)
  capacityVolumeM3?: number | null;

  @ValidateIf((o) => o.status !== undefined)
  @IsIn(VEHICLE_STATUS_INPUTS)
  status?: VehicleStatusInput;

  @IsOptional()
  @Transform(({ value }) => (value === '' ? null : value))
  @IsUUID('4')
  assignedDriverId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class AssignVehicleDto {
  @IsOptional()
  @Transform(({ value }) => (value === '' ? null : value))
  @IsUUID('4')
  driverId?: string | null;
}
