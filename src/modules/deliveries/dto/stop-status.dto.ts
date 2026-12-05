import { IsOptional, IsString, MaxLength } from 'class-validator';

export class FailStopDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class SkipStopDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}
