import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PROXY_SETTINGS_ID, ProxySettingsRow } from './proxy-settings.entity';
import { ProxyService } from './proxy.service';

/**
 * Stored settings of the proxy on the aoox host. The value is mirrored into
 * `ProxyService.hostReadTimeout` so `localSettings` stays synchronous.
 */
@Injectable()
export class ProxyHostSettingsService implements OnModuleInit {
  private readonly logger = new Logger(ProxyHostSettingsService.name);

  constructor(
    @InjectRepository(ProxySettingsRow)
    private readonly repo: Repository<ProxySettingsRow>,
    private readonly proxy: ProxyService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.reload();
  }

  /**
   * Re-reads the stored values into memory (boot, and after an instance restore
   * replaced the table). Never throws: the env value / Traefik default apply
   * meanwhile.
   */
  async reload(): Promise<void> {
    try {
      this.proxy.hostReadTimeout = await this.readTimeout();
    } catch (err) {
      this.logger.warn(`Could not load the proxy settings: ${String(err)}`);
    }
  }

  async readTimeout(): Promise<number | null> {
    const row = await this.repo.findOne({ where: { id: PROXY_SETTINGS_ID } });
    return row?.readTimeoutSeconds ?? null;
  }

  async setReadTimeout(seconds: number | null): Promise<void> {
    await this.repo.upsert(
      {
        id: PROXY_SETTINGS_ID,
        readTimeoutSeconds: seconds,
        updatedAt: new Date(),
      },
      ['id'],
    );
    this.proxy.hostReadTimeout = seconds;
  }
}
