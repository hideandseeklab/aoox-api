import {
  BadGatewayException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ProxyHostSettingsService } from '../proxy/proxy-host-settings.service';
import {
  ProxyService,
  ProxySettings,
  ReadTimeoutSource,
} from '../proxy/proxy.service';
import { RemoteDockerService } from '../server/remote-docker.service';
import { proxySettingsOf } from '../server/server.entity';
import { ServerService } from '../server/server.service';

export interface ReadTimeoutState {
  serverId: string | null;
  /** The value stored in the database (null = not set). */
  stored: number | null;
  /** Effective configured value: stored, else env, else null (Traefik default 60 s). */
  configured: number | null;
  source: ReadTimeoutSource;
  /** What the running proxy container was created with (null = default / not installed). */
  running: number | null;
  proxy: 'not-installed' | 'running' | 'not-running';
  /** The running proxy differs from the configured value. */
  needsRecreate: boolean;
}

@Injectable()
export class ProxyReadTimeoutService {
  private readonly logger = new Logger(ProxyReadTimeoutService.name);

  constructor(
    private readonly proxy: ProxyService,
    private readonly hostSettings: ProxyHostSettingsService,
    private readonly remote: RemoteDockerService,
    private readonly servers: ServerService,
  ) {}

  /** Settings of that proxy, with `readTimeout` replaced by `seconds` when given. */
  private async settings(
    serverId: string | null,
    seconds?: number | null,
  ): Promise<ProxySettings> {
    const base: ProxySettings = serverId
      ? proxySettingsOf(await this.servers.findOrFail(serverId))
      : this.proxy.localSettings;
    return seconds === undefined ? base : { ...base, readTimeout: seconds };
  }

  async state(
    serverId: string | null,
    seconds?: number | null,
  ): Promise<ReadTimeoutState> {
    const settings = await this.settings(serverId, seconds);
    let status: Awaited<ReturnType<ProxyService['statusOn']>>;
    try {
      const docker = await this.remote.forServer(serverId);
      status = await this.proxy.statusOn(docker, settings);
    } catch (err) {
      this.logger.warn(`Proxy state read failed: ${String(err)}`);
      throw new BadGatewayException(
        'The proxy could not be reached; check that Docker (or the server) is reachable',
      );
    }
    const proxyState = !status.installed
      ? 'not-installed'
      : status.running
        ? 'running'
        : 'not-running';
    return {
      serverId,
      stored: settings.readTimeout ?? null,
      configured: status.configuredReadTimeout,
      source: status.readTimeoutSource,
      running: status.readTimeout,
      proxy: proxyState,
      needsRecreate:
        proxyState === 'running' &&
        status.readTimeout !== status.configuredReadTimeout,
    };
  }

  private async persist(
    serverId: string | null,
    seconds: number | null,
  ): Promise<void> {
    if (serverId) {
      await this.servers.repo.update(serverId, {
        proxyReadTimeoutSeconds: seconds,
      });
    } else {
      await this.hostSettings.setReadTimeout(seconds);
    }
  }

  async set(
    serverId: string | null,
    seconds: number | null,
    acceptProxyRestart: boolean,
  ): Promise<ReadTimeoutState> {
    const previous = (await this.settings(serverId)).readTimeout ?? null;
    // What the proxy would look like with the new value, before anything is saved.
    const wanted = await this.state(serverId, seconds);
    if (wanted.needsRecreate && !acceptProxyRestart) {
      throw new ConflictException({
        message:
          'Changing the read timeout recreates the proxy: a few seconds without service for every domain on it (certificates and other routes stay). Confirm to continue.',
        error: 'Conflict',
        statusCode: 409,
        code: 'proxy-restart-required',
      });
    }
    await this.persist(serverId, seconds);
    if (wanted.needsRecreate) {
      try {
        const docker = await this.remote.forServer(serverId);
        await this.proxy.recreateWithReadTimeout(
          docker,
          await this.settings(serverId, seconds),
        );
      } catch (err) {
        this.logger.warn(
          `Proxy recreate for the read timeout failed: ${String(err)}`,
        );
        await this.persist(serverId, previous);
        throw new BadGatewayException(
          'The proxy could not be recreated, so the read timeout was not changed',
        );
      }
    }
    return this.state(serverId);
  }
}
