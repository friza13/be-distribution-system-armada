import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateEmergencyStatusDto {
  @IsNotEmpty()
  @IsIn(['ACKNOWLEDGED', 'RESOLVED', 'FALSE_ALARM'])
  status: 'ACKNOWLEDGED' | 'RESOLVED' | 'FALSE_ALARM';

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
