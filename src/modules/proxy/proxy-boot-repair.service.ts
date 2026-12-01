import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { DockerService } from '../docker/docker.service';
import { ProxyService } from './proxy.service';

/** Delay after boot before the one-time check (lets migrations and the daemon settle). */
export const BOOT_REPAIR_DELAY_MS = 20_000;

/**
 * One-time repair at API start: a host proxy that runs without the `le`
 * resolver although an ACME email is configured (provisioned before the email
 * existed) serves Traefik's default certificate. Updating aoox only replaces
 * the api/web images, so without this an already broken install stays broken
 * until the owner saves a domain. The check is the same
 * `ProxyService.ensureAcmeResolver` the label-building flows use, so it is a
 * no-op without an email, with a stopped/missing proxy or a matching one.
 * Host proxy only: remote servers' proxies are repaired by the flows that
 * label https hosts on them. Never blocks boot, never throws.
 */
@Injectable()
export class ProxyBootRepairService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ProxyBootRepairService.name);

  constructor(
    private readonly proxy: ProxyService,
    private readonly docker: DockerService,
  ) {}

  onApplicationBootstrap(): void {
    // Unit/e2e test apps must never reach a real daemon.
    if (process.env.NODE_ENV === 'test') return;
    setTimeout(() => void this.repair(), BOOT_REPAIR_DELAY_MS).unref();
  }

  async repair(): Promise<boolean> {
    try {
      const recreated = await this.proxy.ensureAcmeResolver(
        this.docker,
        this.proxy.localSettings,
      );
      if (recreated) {
        this.logger.warn(
          "aoox-proxy had no Let's Encrypt resolver although an ACME email is set; recreated it (routed apps were down for a few seconds)",
        );
      }
      return recreated;
    } catch (err) {
      this.logger.warn(
        `Boot check of the proxy ACME resolver skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
}
