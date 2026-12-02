import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { IsOptional, IsUUID } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import {
  ProxyReadTimeoutService,
  ReadTimeoutState,
} from './proxy-read-timeout.service';

class ReadTimeoutQueryDto {
  @IsOptional()
  @IsUUID()
  serverId?: string;
}

@Controller('proxy/read-timeout')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner', 'admin')
export class GetReadTimeoutController {
  constructor(private readonly service: ProxyReadTimeoutService) {}

  @Get()
  get(@Query() q: ReadTimeoutQueryDto): Promise<ReadTimeoutState> {
    return this.service.state(q.serverId ?? null);
  }
}
