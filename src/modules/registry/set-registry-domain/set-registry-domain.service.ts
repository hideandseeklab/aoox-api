import {
  BadGatewayException,
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { BackupDestinationService } from '../../backup-destination/backup-destination.service';
import { DockerService } from '../../docker/docker.service';
import { ProxyService } from '../../proxy/proxy.service';
import { RegistryDto, RegistryService } from '../registry.service';
import { SelfHostedRegistryService } from '../self-hosted-registry.service';
import { SetRegistryDomainDto } from './set-registry-domain.dto';

/**
 * Puts the self-hosted registry behind the built-in proxy on its own domain,
 * so `docker push`/`login` get a trusted cert instead of needing an
 * `insecure-registries` entry on every other Docker daemon (see AGENTS.md
 * "Credentials for external clients" and the Swarm registry-reachability warning).
 */
/** The registry plus whether the proxy was recreated to get a Let's Encrypt resolver (routed apps were down for a few seconds). */
export type SetRegistryDomainResult = RegistryDto & { proxyRecreated: boolean };

@Injectable()
export class SetRegistryDomainService {
  constructor(
    private readonly registries: RegistryService,
    private readonly selfHosted: SelfHostedRegistryService,
    private readonly proxy: ProxyService,
    private readonly destinations: BackupDestinationService,
    private readonly proxyDocker: DockerService,
  ) {}

  async execute(
    id: string,
    dto: SetRegistryDomainDto,
  ): Promise<SetRegistryDomainResult> {
    const registry = await this.registries.findOrFail(id);
    if (registry.type !== 'self-hosted') {
      throw new BadRequestException(
        'Only the self-hosted registry can be given a domain',
      );
    }

    const domain = dto.domain?.trim().toLowerCase() ?? null;
    let labels: Record<string, string> = {};
    let proxyRecreated = false;
    if (domain) {
      const status = await this.proxy.status();
      if (!status.installed || !status.running) {
        throw new BadRequestException(
          'Provision the reverse proxy first (Settings -> Reverse proxy).',
        );
      }
      if (!status.acmeEmail) {
        throw new BadRequestException(
          "A Let's Encrypt email is required: without a trusted certificate, " +
            "docker push/login will reject the registry's domain. Set the ACME " +
            'email (Settings -> Domain, or PROXY_ACME_EMAIL), then try again.',
        );
      }
      // The labels below name the `le` resolver, but the RUNNING proxy may
      // have been provisioned before the email existed and then has none:
      // Traefik would serve its built-in default certificate and docker push
      // fails with "x509: certificate is valid for ...traefik.default".
      try {
        proxyRecreated = await this.proxy.ensureAcmeResolver(
          this.proxyDocker,
          this.proxy.localSettings,
        );
      } catch (err) {
        throw new BadGatewayException(
          `The proxy could not be recreated with the ACME email: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      labels = ProxyService.buildLabels(
        'aoox-registry',
        5000,
        [{ host: domain, https: true }],
        { httpsPort: status.httpsPort, acme: true },
      );
    }

    const destination = registry.storageDestinationId
      ? (await this.destinations.resolve(registry.storageDestinationId)).config
      : null;
    await this.selfHosted.setDomain(labels, destination);

    registry.domain = domain;
    registry.url = domain ?? this.selfHosted.publicUrl;
    await this.registries.repo.save(registry);
    return { ...this.registries.toDto(registry), proxyRecreated };
  }
}
