import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import {
  PROXY_CERTS_DIR,
  PROXY_CERTS_VOLUME,
} from '../certificate/certs-config';
import {
  composeLabels,
  DockerHandle,
  DockerService,
} from '../docker/docker.service';
import { ProxyDnsBindingService } from '../dns-provider/proxy-dns-binding.service';
import { MIDDLEWARE_REF } from './middleware-ref';
import {
  readTimeoutFlags,
  readTimeoutFromEnv,
  readTimeoutOf,
} from './read-timeout';

/**
 * Traefik reverse proxy managed by aoox: routes domains to application
 * containers via Docker labels. One per install.
 * Config keys follow https://doc.traefik.io/traefik/ (v3).
 */
export const PROXY_CONTAINER = 'aoox-proxy';
export const PROXY_IMAGE = 'traefik:v3';
export const PROXY_ACME_VOLUME = 'aoox_proxy_acme';
/** Bridge network shared by the proxy and every application container. */
export const APP_NETWORK = 'aoox';
/** Attachable overlay for swarm services (created by SwarmService.init). */
export const SWARM_NETWORK = 'aoox-swarm';
export const CERT_RESOLVER = 'le';
/**
 * Second ACME resolver (DNS-01 through the DNS provider), only present on
 * proxies that have a DNS connection bound. Own storage file: two resolvers
 * must not share one acme.json.
 */
export const DNS_CERT_RESOLVER = 'le-dns';
const DNS_ACME_STORAGE = '/letsencrypt/acme-dns.json';
const DNS_RESOLVER_PROVIDER_FLAG = `--certificatesresolvers.${DNS_CERT_RESOLVER}.acme.dnschallenge.provider=cloudflare`;

/** A host routed to a container. `customCert`: serve an uploaded certificate, not ACME. */
export interface RoutedDomain {
  host: string;
  https: boolean;
  customCert?: boolean;
  /**
   * Obtain the certificate through the DNS-01 resolver (only honoured when the
   * proxy has it, see `buildLabels` `dnsResolver`). `main` set = one wildcard
   * certificate for `main` + `*.main` shared by every host under it.
   */
  dns?: { main?: string };
  /**
   * `name@file` middlewares (from the operator dynamic config files) in front
   * of this host, applied in this order. Entries that are not `name@file`
   * are dropped so nothing else can reach a label value.
   */
  middlewares?: string[];
}

export interface ProxyStatus {
  installed: boolean;
  running: boolean;
  state: string | null;
  containerId: string | null;
  httpPort: number;
  httpsPort: number;
  acmeEmail: string | null;
  /**
   * The ACME email the RUNNING container was created with (read from its
   * command), null = it has no Let's Encrypt resolver or is not installed.
   * Differs from `acmeEmail` when the email was configured after the proxy was
   * provisioned: https hosts then get Traefik's default certificate until the
   * proxy is recreated (saving a domain does that automatically).
   */
  acmeResolverEmail: string | null;
  /**
   * Whether this proxy container can serve uploaded certificates (file
   * provider + cert volume). False for proxies created by an older aoox; they
   * are recreated once, automatically, when the first custom certificate is
   * assigned. Meaningless (false) while not installed.
   */
  customCerts: boolean;
  /** The running container has the DNS-01 resolver (`le-dns`). False while not installed. */
  dnsChallenge: boolean;
  /**
   * Entrypoint read timeout (seconds) the RUNNING container was created with,
   * null = Traefik's default (60 s) or not installed.
   */
  readTimeout: number | null;
  /**
   * The effective configured value (settings stored in the database, else env
   * `PROXY_READ_TIMEOUT`; null = Traefik default); applied on the next (re)provision.
   */
  configuredReadTimeout: number | null;
  /** Where `configuredReadTimeout` comes from. */
  readTimeoutSource: ReadTimeoutSource;
}

export type ReadTimeoutSource = 'db' | 'env' | 'default';

/** Ports and ACME for one proxy: env for the aoox host, a row for remote servers. */
export interface ProxySettings {
  httpPort: number;
  httpsPort: number;
  acmeEmail: string | null;
  acmeStaging: boolean;
  /** Server the proxy belongs to (null/undefined = the aoox host); selects its DNS binding. */
  serverId?: string | null;
  /** Set by callers that built labels for a proxy that really has `le-dns`. */
  dnsChallenge?: boolean;
  /**
   * Read timeout stored for this proxy (seconds; host: `proxy_settings`, server:
   * its row). null/undefined = not set there: env `PROXY_READ_TIMEOUT`, then
   * Traefik's default.
   */
  readTimeout?: number | null;
}

/** Valid middleware refs of a domain, in order, without repeats. */
function middlewaresOf(d: RoutedDomain): string[] {
  return [...new Set(d.middlewares ?? [])].filter((m) =>
    MIDDLEWARE_REF.test(m),
  );
}

/**
 * Hosts grouped by their middleware list: Traefik attaches middlewares to a
 * router, and one router serves several hosts, so each distinct list gets its
 * own router. The group without middlewares keeps the plain router name (so
 * labels of domains without middlewares are exactly what they always were);
 * the others get `-m<hash of the list>`, stable whatever the other domains are.
 */
function byMiddlewares(
  domains: RoutedDomain[],
): Array<{ suffix: string; middlewares: string[]; hosts: string[] }> {
  const groups = new Map<
    string,
    { suffix: string; middlewares: string[]; hosts: string[] }
  >();
  for (const d of domains) {
    const middlewares = middlewaresOf(d);
    const key = middlewares.join(',');
    let g = groups.get(key);
    if (!g) {
      const suffix =
        key === ''
          ? ''
          : `-m${createHash('sha1').update(key).digest('hex').slice(0, 8)}`;
      g = { suffix, middlewares, hosts: [] };
      groups.set(key, g);
    }
    g.hosts.push(d.host);
  }
  return [...groups.values()];
}

/** Backend attempts per request (the dead server, then the live ones). */
export const RETRY_ATTEMPTS = 3;
export const RETRY_INITIAL_INTERVAL = '100ms';

@Injectable()
export class ProxyService {
  private readonly logger = new Logger(ProxyService.name);

  constructor(
    private readonly docker: DockerService,
    private readonly config: ConfigService,
    private readonly dnsBindings: ProxyDnsBindingService,
  ) {}

  get httpPort(): number {
    return Number(this.config.get<string>('PROXY_HTTP_PORT') ?? 80);
  }

  get httpsPort(): number {
    return Number(this.config.get<string>('PROXY_HTTPS_PORT') ?? 443);
  }

  get acmeEmail(): string | null {
    return this.config.get<string>('PROXY_ACME_EMAIL')?.trim() || null;
  }

  /** Settings of the proxy on the aoox host (env). */
  get localSettings(): ProxySettings {
    return {
      httpPort: this.httpPort,
      httpsPort: this.httpsPort,
      acmeEmail: this.acmeEmail,
      acmeStaging: this.config.get<string>('PROXY_ACME_STAGING') === 'true',
      serverId: null,
      readTimeout: this.hostReadTimeout,
    };
  }

  /**
   * Host proxy read timeout stored in the database (seconds, null = unset).
   * Kept in memory so `localSettings` stays synchronous; loaded at boot and
   * updated on save by ProxyHostSettingsService.
   */
  hostReadTimeout: number | null = null;

  /** DB value, else env, else Traefik's default - for one proxy's settings. */
  effectiveReadTimeout(
    settings: Pick<ProxySettings, 'readTimeout' | 'serverId'>,
  ): {
    seconds: number | null;
    source: ReadTimeoutSource;
  } {
    // A hand-built host settings object that never set `readTimeout` (undefined,
    // no server) still gets the stored host value instead of silently dropping it.
    const stored =
      settings.readTimeout === undefined && !settings.serverId
        ? this.hostReadTimeout
        : settings.readTimeout;
    if (stored != null) {
      return { seconds: stored, source: 'db' };
    }
    const env = this.readTimeoutSeconds;
    return env !== null
      ? { seconds: env, source: 'env' }
      : { seconds: null, source: 'default' };
  }

  /** `PROXY_READ_TIMEOUT` in seconds, null = not set / invalid (Traefik default). Warns on an invalid value, never throws. */
  get readTimeoutSeconds(): number | null {
    const { seconds, invalid } = readTimeoutFromEnv(
      this.config.get<string>('PROXY_READ_TIMEOUT'),
    );
    if (invalid && !this.warnedReadTimeout) {
      this.warnedReadTimeout = true;
      this.logger.warn(
        'PROXY_READ_TIMEOUT is not whole seconds or a duration like 300s/5m within 1-86400: ignored (Traefik default applies)',
      );
    }
    return seconds;
  }

  private warnedReadTimeout = false;

  status(): Promise<ProxyStatus> {
    return this.statusOn(this.docker, this.localSettings);
  }

  provision(): Promise<void> {
    return this.provisionOn(this.docker, this.localSettings);
  }

  remove(purge: boolean): Promise<void> {
    return this.removeOn(this.docker, purge);
  }

  async statusOn(
    docker: DockerHandle,
    settings: ProxySettings,
  ): Promise<ProxyStatus> {
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    const inspect = c ? await docker.engine.inspectContainer(c.Id) : null;
    const configured = this.effectiveReadTimeout(settings);
    return {
      installed: !!c,
      running: c?.State === 'running',
      state: c?.State ?? null,
      containerId: c?.Id ?? null,
      httpPort: settings.httpPort,
      httpsPort: settings.httpsPort,
      acmeEmail: settings.acmeEmail,
      acmeResolverEmail: inspect ? ProxyService.acmeEmailOf(inspect) : null,
      customCerts: inspect ? ProxyService.supportsCustomCerts(inspect) : false,
      dnsChallenge: inspect
        ? ProxyService.supportsDnsChallenge(inspect)
        : false,
      readTimeout: inspect ? readTimeoutOf(inspect) : null,
      configuredReadTimeout: configured.seconds,
      readTimeoutSource: configured.source,
    };
  }

  /** Pure: was this proxy container created with the DNS-01 resolver? */
  static supportsDnsChallenge(inspect: {
    Config: { Cmd?: string[] | null };
  }): boolean {
    return (inspect.Config.Cmd ?? []).includes(DNS_RESOLVER_PROVIDER_FLAG);
  }

  /** Does the proxy on `docker` really run the DNS-01 resolver? (Truth = the container, not the DB.) */
  async dnsChallengeActive(docker: DockerHandle): Promise<boolean> {
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    if (!c) return false;
    const inspect = await docker.engine.inspectContainer(c.Id);
    return !!inspect && ProxyService.supportsDnsChallenge(inspect);
  }

  /** Pure: does this proxy container have the file provider and the cert volume? */
  static supportsCustomCerts(inspect: {
    Config: { Cmd?: string[] | null };
    HostConfig?: { Binds?: string[] | null };
  }): boolean {
    const cmd = inspect.Config.Cmd ?? [];
    const binds = inspect.HostConfig?.Binds ?? [];
    return (
      cmd.includes(`--providers.file.directory=${PROXY_CERTS_DIR}`) &&
      binds.includes(`${PROXY_CERTS_VOLUME}:${PROXY_CERTS_DIR}`)
    );
  }

  /**
   * Pure: the settings a running proxy container was created with, read back
   * from its command line and port bindings. Used to recreate it faithfully
   * (the panel-domain flow can have provisioned it with an ACME email that
   * differs from env, so env is not a safe source for a recreate).
   */
  static settingsOf(
    inspect: {
      Config: { Cmd?: string[] | null };
      HostConfig?: {
        PortBindings?: Record<string, { HostPort: string }[] | null>;
      };
    },
    fallback: ProxySettings,
  ): ProxySettings {
    const cmd = inspect.Config.Cmd ?? [];
    const prefix = `--certificatesresolvers.${CERT_RESOLVER}.acme.`;
    const email = cmd.find((c) => c.startsWith(`${prefix}email=`));
    const caserver = cmd.find((c) => c.startsWith(`${prefix}caserver=`));
    const port = (p: string, dflt: number) => {
      const n = Number(inspect.HostConfig?.PortBindings?.[p]?.[0]?.HostPort);
      return Number.isInteger(n) && n > 0 ? n : dflt;
    };
    return {
      httpPort: port('80/tcp', fallback.httpPort),
      httpsPort: port('443/tcp', fallback.httpsPort),
      acmeEmail: email ? email.slice(`${prefix}email=`.length) : null,
      acmeStaging: !!caserver && caserver.includes('staging'),
      serverId: fallback.serverId,
      // Never read back from the container: the stored value is the truth, so
      // every recreate (ACME, certificates, DNS-01, swarm) keeps it.
      ...(fallback.readTimeout !== undefined
        ? { readTimeout: fallback.readTimeout }
        : {}),
    };
  }

  /**
   * A running proxy created before custom certificates existed has neither
   * the file provider nor the cert volume: recreate it once, with the settings
   * it already runs with (ports, ACME email/staging) and the same ACME
   * volume, so issued certificates and other routes are untouched (a few
   * seconds of downtime). Returns true when it was recreated.
   */
  async upgradeToCustomCerts(
    docker: DockerHandle,
    fallback: ProxySettings,
  ): Promise<boolean> {
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    if (!c || c.State !== 'running') return false;
    const inspect = await docker.engine.inspectContainer(c.Id);
    if (!inspect || ProxyService.supportsCustomCerts(inspect)) return false;
    await this.provisionOn(docker, ProxyService.settingsOf(inspect, fallback));
    this.logger.log(
      `Proxy on ${docker.engine.target} recreated to support custom certificates`,
    );
    return true;
  }

  /** Pure: the ACME email (HTTP-01 resolver `le`) a proxy container was created with, null = no resolver. */
  static acmeEmailOf(inspect: {
    Config: { Cmd?: string[] | null };
  }): string | null {
    return ProxyService.settingsOf(inspect, {
      httpPort: 80,
      httpsPort: 443,
      acmeEmail: null,
      acmeStaging: false,
    }).acmeEmail;
  }

  /**
   * Pure: must a running proxy be recreated so that it serves ACME
   * certificates for `wanted`? True when it runs without the `le` resolver or
   * with another email. A proxy that already matches (an idempotent re-save)
   * and a request without an email (never downgrade a working resolver) are
   * left alone.
   */
  static needsAcmeRecreate(
    current: string | null,
    wanted: string | null,
  ): boolean {
    return !!wanted && current !== wanted;
  }

  /** Does the RUNNING proxy on `docker` need recreating for ACME email `wanted`? (Truth = the container.) */
  async acmeRecreateNeeded(
    docker: DockerHandle,
    wanted: string | null,
  ): Promise<boolean> {
    if (!wanted) return false;
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    if (!c || c.State !== 'running') return false;
    const inspect = await docker.engine.inspectContainer(c.Id);
    if (!inspect) return false;
    return ProxyService.needsAcmeRecreate(
      ProxyService.acmeEmailOf(inspect),
      wanted,
    );
  }

  private readonly acmeQueues = new Map<string, Promise<unknown>>();

  /**
   * Call before relying on labels with `certresolver=le` (an https host routed
   * through this proxy). Labels are built from `settings.acmeEmail` (env or the
   * server row), but what serves the certificate is the RUNNING container: one
   * provisioned before the email existed (or with another one) has no `le`
   * resolver, and Traefik then silently serves its built-in default
   * certificate. When an email is configured and the running proxy lacks it,
   * recreate the proxy once (same mechanics as the panel domain). No email,
   * a proxy that is stopped/missing, or one that already matches: untouched.
   * Serialised per daemon so concurrent callers recreate at most once.
   * Returns true when the proxy was recreated (routed apps were down briefly).
   */
  ensureAcmeResolver(
    docker: DockerHandle,
    settings: ProxySettings,
  ): Promise<boolean> {
    const wanted = settings.acmeEmail;
    if (!wanted) return Promise.resolve(false);
    const key = docker.engine.target;
    const run = (this.acmeQueues.get(key) ?? Promise.resolve()).then(
      () => this.recreateWithAcme(docker, wanted, settings),
      () => this.recreateWithAcme(docker, wanted, settings),
    );
    const tail = run.catch(() => undefined);
    this.acmeQueues.set(key, tail);
    void tail.then(() => {
      if (this.acmeQueues.get(key) === tail) this.acmeQueues.delete(key);
    });
    return run;
  }

  /**
   * Recreates the running proxy once with ACME email `wanted`, keeping what it
   * already runs with (ports, staging flag, swarm/file provider flags, the
   * ACME and certs volumes, the DNS-01 binding), a few seconds of downtime for
   * every routed app. Returns false (and touches nothing) when it already
   * matches or is not running.
   */
  async recreateWithAcme(
    docker: DockerHandle,
    wanted: string,
    fallback: ProxySettings,
  ): Promise<boolean> {
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    if (!c || c.State !== 'running') return false;
    const inspect = await docker.engine.inspectContainer(c.Id);
    if (
      !inspect ||
      !ProxyService.needsAcmeRecreate(ProxyService.acmeEmailOf(inspect), wanted)
    ) {
      return false;
    }
    await this.provisionOn(docker, {
      ...ProxyService.settingsOf(inspect, fallback),
      acmeEmail: wanted,
    });
    this.logger.log(
      `Proxy on ${docker.engine.target} recreated with ACME email ${wanted}`,
    );
    return true;
  }

  /**
   * Recreates a RUNNING proxy so a changed read timeout (already in
   * `fallback.readTimeout`) applies: ports and ACME are read back from the
   * container like the other recreates; ACME/certs volumes and the DNS-01
   * binding survive. Returns false (touching nothing) when it is not running.
   */
  async recreateWithReadTimeout(
    docker: DockerHandle,
    fallback: ProxySettings,
  ): Promise<boolean> {
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    if (!c || c.State !== 'running') return false;
    const inspect = await docker.engine.inspectContainer(c.Id);
    if (!inspect) return false;
    await this.provisionOn(docker, ProxyService.settingsOf(inspect, fallback));
    this.logger.log(
      `Proxy on ${docker.engine.target} recreated to apply the read timeout`,
    );
    return true;
  }

  /** Creates the network + acme volume and starts Traefik on `docker` (local host or a remote server). */
  async provisionOn(
    docker: DockerHandle,
    settings: ProxySettings,
  ): Promise<void> {
    await docker.ensureImage(PROXY_IMAGE);
    await docker.ensureNetwork(APP_NETWORK);
    await docker.engine.createVolume(PROXY_ACME_VOLUME);
    // Uploaded certificates (written by CertificateSyncService); persists
    // across proxy recreation like the ACME state.
    await docker.engine.createVolume(PROXY_CERTS_VOLUME);

    // On a swarm manager Traefik also reads service labels (apps in
    // deployMode 'service'); v3 has it as a separate provider.
    const info = await docker.engine.systemInfo();
    const swarm =
      info.Swarm?.LocalNodeState === 'active' && !!info.Swarm.ControlAvailable;
    const cmd = [
      '--providers.docker=true',
      '--providers.docker.exposedbydefault=false',
      `--providers.docker.network=${APP_NETWORK}`,
      ...(swarm
        ? [
            '--providers.swarm=true',
            '--providers.swarm.exposedbydefault=false',
            `--providers.swarm.network=${SWARM_NETWORK}`,
            // The swarm provider polls (no events): keep retired tasks short-lived in the router.
            '--providers.swarm.refreshSeconds=3',
          ]
        : []),
      // Custom certificates: Traefik reloads this directory on change, so
      // assigning/replacing one never recreates the proxy.
      `--providers.file.directory=${PROXY_CERTS_DIR}`,
      '--providers.file.watch=true',
      `--entrypoints.web.address=:80`,
      `--entrypoints.websecure.address=:443`,
      // Backends are containers on the local bridge/overlay: a dial that takes
      // longer than this is a dead server (default 30 s hangs the request
      // instead of letting the router retry middleware re-send it).
      '--serverstransport.forwardingtimeouts.dialtimeout=1s',
      '--log.level=INFO',
    ];
    // Static config: how long a client may take to send a whole request
    // (body included). Same value on every proxy this panel provisions.
    const readTimeout = this.effectiveReadTimeout(settings).seconds;
    if (readTimeout !== null) cmd.push(...readTimeoutFlags(readTimeout));
    const email = settings.acmeEmail;
    if (email) {
      cmd.push(
        `--certificatesresolvers.${CERT_RESOLVER}.acme.email=${email}`,
        `--certificatesresolvers.${CERT_RESOLVER}.acme.storage=/letsencrypt/acme.json`,
        `--certificatesresolvers.${CERT_RESOLVER}.acme.httpchallenge.entrypoint=web`,
      );
      if (settings.acmeStaging) {
        cmd.push(
          `--certificatesresolvers.${CERT_RESOLVER}.acme.caserver=https://acme-staging-v02.api.letsencrypt.org/directory`,
        );
      }
    }

    // DNS-01: a second resolver when this proxy has a DNS connection bound.
    // The token travels in the container env (visible to `docker inspect`
    // on the host, like every other secret aoox hands to a container).
    const dns = await this.dnsBindings.credentialsFor(settings.serverId);
    const dnsEnabled = !!dns && !!email;
    if (dns && !email) {
      this.logger.warn(
        `DNS-01 is configured for the proxy on ${docker.engine.target} but it has no ACME email: skipped`,
      );
    }
    if (dns && email) {
      const r = `--certificatesresolvers.${DNS_CERT_RESOLVER}.acme.`;
      cmd.push(
        `${r}email=${email}`,
        `${r}storage=${DNS_ACME_STORAGE}`,
        DNS_RESOLVER_PROVIDER_FLAG,
      );
      if (settings.acmeStaging) {
        cmd.push(
          `${r}caserver=https://acme-staging-v02.api.letsencrypt.org/directory`,
        );
      }
    }

    const existing = await docker.findContainerByName(PROXY_CONTAINER);
    if (existing) await docker.engine.removeContainer(existing.Id, true);
    const id = await docker.engine.createContainer(
      {
        Image: PROXY_IMAGE,
        Cmd: cmd,
        ...(dnsEnabled ? { Env: [`CF_DNS_API_TOKEN=${dns.token}`] } : {}),
        Labels: {
          'aoox.component': 'proxy',
          ...composeLabels('proxy'),
        },
        ExposedPorts: { '80/tcp': {}, '443/tcp': {} },
        HostConfig: {
          RestartPolicy: { Name: 'unless-stopped' },
          LogConfig: this.docker.logConfig,
          NetworkMode: APP_NETWORK,
          PortBindings: {
            '80/tcp': [{ HostPort: String(settings.httpPort) }],
            '443/tcp': [{ HostPort: String(settings.httpsPort) }],
          },
          Binds: [
            `${docker.hostDockerSocket}:/var/run/docker.sock:ro`,
            `${PROXY_ACME_VOLUME}:/letsencrypt`,
            `${PROXY_CERTS_VOLUME}:${PROXY_CERTS_DIR}`,
          ],
        },
      },
      PROXY_CONTAINER,
    );
    if (swarm) await docker.engine.connectNetwork(SWARM_NETWORK, id);
    await docker.engine.startContainer(id);
    this.logger.log(
      `Proxy started on ${docker.engine.target} :${settings.httpPort}/:${settings.httpsPort} (acme: ${email ? 'on' : 'off'}, dns-01: ${dnsEnabled ? 'on' : 'off'}, swarm: ${swarm ? 'on' : 'off'})`,
    );
  }

  async removeOn(docker: DockerHandle, purge: boolean): Promise<void> {
    const c = await docker.findContainerByName(PROXY_CONTAINER);
    if (c) await docker.engine.removeContainer(c.Id, true);
    if (purge) {
      await docker.engine
        .removeVolume(PROXY_ACME_VOLUME)
        .catch(() => undefined);
    }
  }

  /** Labels for an application container using this install's ports/ACME. */
  labelsFor(
    routerName: string,
    port: number,
    domains: RoutedDomain[],
    settings: ProxySettings = this.localSettings,
    extra: { retry?: boolean } = {},
  ): Record<string, string> {
    return ProxyService.buildLabels(routerName, port, domains, {
      httpsPort: settings.httpsPort,
      acme: settings.acmeEmail !== null,
      dnsResolver: settings.dnsChallenge === true,
      retry: extra.retry === true,
    });
  }

  /**
   * Traefik labels for a container. `routerName` must be unique per app.
   * Routers: `<name>` (web, plain-http hosts), `<name>-secure` (websecure +
   * ACME, https hosts) and — only when a cert resolver exists, so we never
   * redirect onto Traefik's self-signed default — `<name>-redirect` (web,
   * https hosts → 301 to https). Without ACME, https hosts stay reachable
   * on plain http like before. https hosts with an uploaded certificate
   * (`customCert`) get `<name>-secure-custom` (websecure, `tls=true`, no
   * resolver) and are always redirected from http, ACME or not.
   * Operator middlewares (`middlewares`, `name@file`) go on the routers that
   * serve the host: the https routers, and the plain-http router for hosts
   * that are served over http (never the redirect router, which only sends
   * the browser to https and keeps its own `-https` middleware).
   */
  static buildLabels(
    routerName: string,
    port: number,
    domains: RoutedDomain[],
    opts: {
      httpsPort: number;
      acme: boolean;
      dnsResolver?: boolean;
      /** Put a `retry` middleware in front of every serving router (see RETRY_ATTEMPTS). */
      retry?: boolean;
    },
  ): Record<string, string> {
    if (domains.length === 0) return {};
    const rule = (hosts: string[]) =>
      hosts.map((h) => `Host(\`${h}\`)`).join(' || ');
    // https hosts with an uploaded certificate never go through ACME; the
    // rest keep the previous behaviour exactly.
    const custom = domains
      .filter((d) => d.https && d.customCert)
      .map((d) => d.host);
    const secure = domains
      .filter((d) => d.https && !d.customCert)
      .map((d) => d.host);
    // https hosts that ask for DNS-01 and whose proxy has the resolver; with
    // no resolver they silently keep the HTTP-01 behaviour below.
    const dnsDomains = opts.dnsResolver
      ? domains.filter((d) => d.https && !d.customCert && d.dns)
      : [];
    const dnsHosts = new Set(dnsDomains.map((d) => d.host));
    // Custom-certificate hosts always redirect (they are https for certain,
    // the certificate is ours); ACME hosts only once a resolver exists.
    const redirectHosts = [...(opts.acme ? secure : []), ...custom];
    const redirect = redirectHosts.length > 0;
    // Hosts that must still answer on plain http.
    const plain = domains
      .map((d) => d.host)
      .filter((h) => !redirectHosts.includes(h));

    const labels: Record<string, string> = {
      'traefik.enable': 'true',
      [`traefik.http.services.${routerName}.loadbalancer.server.port`]:
        String(port),
    };
    // Retry first, so it also wraps the operator middlewares. It only re-sends
    // a request when the backend produced no response (refused/reset), which is
    // what a container that was just removed looks like to Traefik for a moment.
    const retryName = `${routerName}-retry`;
    if (opts.retry) {
      labels[`traefik.http.middlewares.${retryName}.retry.attempts`] =
        String(RETRY_ATTEMPTS);
      labels[`traefik.http.middlewares.${retryName}.retry.initialinterval`] =
        RETRY_INITIAL_INTERVAL;
    }
    // Middlewares defined by these very labels are referenced WITHOUT a provider
    // suffix: Traefik resolves a bare name in the router's own provider, which is
    // `docker` for a container but `swarm` for a service, so `@docker` made
    // every service-mode router fail and get dropped. Only operator middlewares
    // from dynamic config files carry `@file`.
    const chainOf = (list: string[]): string[] =>
      opts.retry ? [retryName, ...list] : list;
    for (const g of byMiddlewares(
      domains.filter((d) => plain.includes(d.host)),
    )) {
      const name = `${routerName}${g.suffix}`;
      labels[`traefik.http.routers.${name}.rule`] = rule(g.hosts);
      labels[`traefik.http.routers.${name}.entrypoints`] = 'web';
      labels[`traefik.http.routers.${name}.service`] = routerName;
      const chain = chainOf(g.middlewares);
      if (chain.length > 0) {
        labels[`traefik.http.routers.${name}.middlewares`] = chain.join(',');
      }
    }
    if (redirect) {
      const name = `${routerName}-redirect`;
      const mw = `${routerName}-https`;
      labels[`traefik.http.routers.${name}.rule`] = rule(redirectHosts);
      labels[`traefik.http.routers.${name}.entrypoints`] = 'web';
      labels[`traefik.http.routers.${name}.service`] = routerName;
      labels[`traefik.http.routers.${name}.middlewares`] = mw;
      labels[`traefik.http.middlewares.${mw}.redirectscheme.scheme`] = 'https';
      labels[`traefik.http.middlewares.${mw}.redirectscheme.permanent`] =
        'true';
      // Traefik omits :443 itself, so this is only visible on custom ports.
      labels[`traefik.http.middlewares.${mw}.redirectscheme.port`] = String(
        opts.httpsPort,
      );
    }
    for (const g of byMiddlewares(
      domains.filter((d) => d.https && !d.customCert && !dnsHosts.has(d.host)),
    )) {
      const name = `${routerName}-secure${g.suffix}`;
      labels[`traefik.http.routers.${name}.rule`] = rule(g.hosts);
      labels[`traefik.http.routers.${name}.entrypoints`] = 'websecure';
      labels[`traefik.http.routers.${name}.service`] = routerName;
      labels[`traefik.http.routers.${name}.tls`] = 'true';
      labels[`traefik.http.routers.${name}.tls.certresolver`] = CERT_RESOLVER;
      const chain = chainOf(g.middlewares);
      if (chain.length > 0) {
        labels[`traefik.http.routers.${name}.middlewares`] = chain.join(',');
      }
    }
    // DNS-01 routers: one per distinct wildcard base (and middleware list).
    const byMain = new Map<string, RoutedDomain[]>();
    for (const d of dnsDomains) {
      const main = d.dns?.main ?? '';
      byMain.set(main, [...(byMain.get(main) ?? []), d]);
    }
    for (const [main, group] of byMain) {
      const mainSuffix =
        main === ''
          ? '-dns'
          : `-dns-${createHash('sha1').update(main).digest('hex').slice(0, 8)}`;
      for (const g of byMiddlewares(group)) {
        const name = `${routerName}-secure${mainSuffix}${g.suffix}`;
        labels[`traefik.http.routers.${name}.rule`] = rule(g.hosts);
        labels[`traefik.http.routers.${name}.entrypoints`] = 'websecure';
        labels[`traefik.http.routers.${name}.service`] = routerName;
        labels[`traefik.http.routers.${name}.tls`] = 'true';
        labels[`traefik.http.routers.${name}.tls.certresolver`] =
          DNS_CERT_RESOLVER;
        if (main !== '') {
          labels[`traefik.http.routers.${name}.tls.domains[0].main`] = main;
          labels[`traefik.http.routers.${name}.tls.domains[0].sans`] =
            `*.${main}`;
        }
        const chain = chainOf(g.middlewares);
        if (chain.length > 0) {
          labels[`traefik.http.routers.${name}.middlewares`] = chain.join(',');
        }
      }
    }
    for (const g of byMiddlewares(
      domains.filter((d) => d.https && d.customCert),
    )) {
      // `tls=true` and no resolver: Traefik picks the uploaded certificate
      // from the file provider by SNI; nothing is ever requested from ACME.
      const name = `${routerName}-secure-custom${g.suffix}`;
      labels[`traefik.http.routers.${name}.rule`] = rule(g.hosts);
      labels[`traefik.http.routers.${name}.entrypoints`] = 'websecure';
      labels[`traefik.http.routers.${name}.service`] = routerName;
      labels[`traefik.http.routers.${name}.tls`] = 'true';
      const chain = chainOf(g.middlewares);
      if (chain.length > 0) {
        labels[`traefik.http.routers.${name}.middlewares`] = chain.join(',');
      }
    }
    return labels;
  }
}
