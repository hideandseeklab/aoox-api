import { Body, Controller, Put, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Roles } from '../../auth/roles.decorator';
import { RolesGuard } from '../../auth/roles.guard';
import { SetReadTimeoutDto } from '../proxy-read-timeout.dto';
import {
  ProxyReadTimeoutService,
  ReadTimeoutState,
} from '../proxy-read-timeout.service';

@Controller('proxy/read-timeout')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('owner')
export class SetReadTimeoutController {
  constructor(private readonly service: ProxyReadTimeoutService) {}

  /** Sets (or clears with null) the proxy read timeout; a running proxy is recreated once confirmed. */
  @Put()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  set(@Body() dto: SetReadTimeoutDto): Promise<ReadTimeoutState> {
    return this.service.set(
      dto.serverId ?? null,
      dto.seconds,
      dto.acceptProxyRestart === true,
    );
  }
}
