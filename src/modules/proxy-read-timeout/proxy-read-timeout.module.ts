import { Module } from '@nestjs/common';
import { ProxyModule } from '../proxy/proxy.module';
import { ServerModule } from '../server/server.module';
import { GetReadTimeoutController } from './get-read-timeout.controller';
import { ProxyReadTimeoutService } from './proxy-read-timeout.service';
import { SetReadTimeoutController } from './set-read-timeout/set-read-timeout.controller';

/**
 * Stored read timeout of the host proxy and of remote server proxies.
 * Imported by AppModule only.
 */
@Module({
  imports: [ProxyModule, ServerModule],
  controllers: [GetReadTimeoutController, SetReadTimeoutController],
  providers: [ProxyReadTimeoutService],
})
export class ProxyReadTimeoutModule {}
