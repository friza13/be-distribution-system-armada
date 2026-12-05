import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  UseGuards,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { FleetService } from './fleet.service';
import { LocationHistoryQueryDto } from './dto/location-history-query.dto';
import {
  CreateVehicleDto,
  UpdateVehicleDto,
  AssignVehicleDto,
} from './dto/vehicle.dto';

@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class FleetController {
  constructor(private readonly fleetService: FleetService) {}

  @Get('vehicles')
  @Roles('ADMIN', 'SUPER_ADMIN', 'OWNER')
  async listVehicles() {
    return this.fleetService.listVehicles();
  }

  @Post('vehicles')
  @Roles('ADMIN', 'SUPER_ADMIN')
  async createVehicle(@Body() dto: CreateVehicleDto) {
    return this.fleetService.createVehicle(dto);
  }

  @Patch('vehicles/:id')
  @Roles('ADMIN', 'SUPER_ADMIN')
  async updateVehicle(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: UpdateVehicleDto,
  ) {
    return this.fleetService.updateVehicle(id, dto);
  }

  @Post('vehicles/:id/assign')
  @Roles('ADMIN', 'SUPER_ADMIN')
  @HttpCode(HttpStatus.OK)
  async assignVehicle(
    @Param('id', new ParseUUIDPipe({ version: '4' })) id: string,
    @Body() dto: AssignVehicleDto,
  ) {
    return this.fleetService.assignVehicle(id, dto);
  }

  @Delete('vehicles/:id')
  @Roles('ADMIN', 'SUPER_ADMIN')
  async deleteVehicle(@Param('id', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.fleetService.deleteVehicle(id);
  }

  @Get('fleet/locations')
  @Roles('ADMIN', 'SUPER_ADMIN', 'OWNER')
  async getFleetLocations(@CurrentUser() user: any) {
    return this.fleetService.getAllActiveDriverLocations(user.id, user.role, user.organizationId || null);
  }

  @Get('drivers/:id/location-history')
  @Roles('ADMIN', 'SUPER_ADMIN', 'OWNER', 'DRIVER')
  async getDriverLocationHistory(
    @Param('id', new ParseUUIDPipe({ version: '4' })) driverId: string,
    @Query() query: LocationHistoryQueryDto,
    @CurrentUser() user: any,
  ) {
    return this.fleetService.getDriverLocationHistory(
      driverId,
      query,
      user.id,
      user.role,
      user.driverId || null,
    );
  }
}
