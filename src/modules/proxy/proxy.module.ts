import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DnsProviderModule } from '../dns-provider/dns-provider.module';
import { DockerModule } from '../docker/docker.module';
import { ProvisionProxyController } from './provision-proxy/provision-proxy.controller';
import { ProvisionProxyService } from './provision-proxy/provision-proxy.service';
import { ProxyStatusController } from './proxy-status/proxy-status.controller';
import { ProxyHostSettingsService } from './proxy-host-settings.service';
import { ProxySettingsRow } from './proxy-settings.entity';
import { ProxyBootRepairService } from './proxy-boot-repair.service';
import { ProxyService } from './proxy.service';
import { RemoveProxyController } from './remove-proxy/remove-proxy.controller';

@Module({
  imports: [
    DockerModule,
    DnsProviderModule,
    TypeOrmModule.forFeature([ProxySettingsRow]),
  ],
  controllers: [
    ProxyStatusController,
    ProvisionProxyController,
    RemoveProxyController,
  ],
  providers: [
    ProxyService,
    ProvisionProxyService,
    ProxyBootRepairService,
    ProxyHostSettingsService,
  ],
  exports: [ProxyService, ProxyHostSettingsService],
})
export class ProxyModule {}
