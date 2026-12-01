import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  envTextValuesToRedact,
  Redactor,
  StreamRedactor,
} from './log-redaction';
import { In, IsNull, Not } from 'typeorm';
import { hostPortBinding } from '../docker/host-port-bind';
import { startWithPortRetry } from '../docker/start-with-port-retry';
import { BuildProgress, RegistryAuth } from '../docker/docker-engine.client';
import {
  composeLabels,
  DockerHandle,
  DockerService,
} from '../docker/docker.service';
import { resourceLimits } from '../docker/resource-limits';
import {
  HEALTHCHECK_WAIT_MS,
  describeHealthFailure,
  isMissingShell,
  NO_SHELL_NOTE,
  healthcheckFor,
} from './healthcheck';
import { dnsRouting } from './cert-mode';
import { bindsFor, prepareMounts } from './mounts';
import { exposedPortsNote, readExposedPorts } from './exposed-ports';
import { GitCredentialService } from '../git-credential/git-credential.service';
import {
  APP_NETWORK,
  ProxyService,
  RoutedDomain,
  SWARM_NETWORK,
} from '../proxy/proxy.service';
import { Registry } from '../registry/registry.entity';
import { RegistryService } from '../registry/registry.service';
import { RemoteDockerService } from '../server/remote-docker.service';
import { DomainConflictService } from '../domain-conflict/domain-conflict.service';
import { ImageDigestService } from './image-digest.service';
import { SwarmDeployService } from './swarm-deploy.service';
import { SwarmService } from '../swarm/swarm.service';
import { serviceSpecFor } from './service-spec';
import { proxySettingsOf } from '../server/server.entity';
import { ServerService } from '../server/server.service';
import { Application, ApplicationStatus } from './application.entity';
import { ApplicationService, containerNameFor } from './application.service';
import { Deployment, DeploymentStatus } from './deployment.entity';
import { DeploymentEventsService } from './deployment-events.service';
import {
  pendingDaemons,
  removeApplicationContainers,
  serverIdOf,
} from './previous-daemons';
import { slugPart } from './built-repositories';
import { CertificateSyncService } from '../certificate/certificate-sync.service';
import { triggerSummary } from './trigger-summary';
import { revertFollowedTag, type FollowRevert } from './follow-revert';
import { EnvResolverService, parseEnvLines } from './env-resolver.service';
import { recordStep } from './deployment-steps';
import { gitContextRef, rootDirectoryError } from './root-directory';
import { NixpacksBuilderService } from './nixpacks-builder.service';
import { RailpackBuilderService } from './railpack-builder.service';
import {
  DEFAULT_NODE_VERSION,
  StaticSiteBuilderService,
} from './static-site-builder.service';

/**
 * Executes a deployment end to end, detached from the HTTP request that
 * queued it: build (daemon clones the git repo) -> push to the self-hosted
 * registry -> replace the running container. Progress and logs are written
 * to the Deployment row so the UI can poll it.
 */
@Injectable()
export class DeploymentRunnerService {
  private readonly logger = new Logger(DeploymentRunnerService.name);

  constructor(
    private readonly docker: DockerService,
    private readonly registries: RegistryService,
    private readonly applications: ApplicationService,
    private readonly events: DeploymentEventsService,
    private readonly credentials: GitCredentialService,
    private readonly proxy: ProxyService,
    private readonly envResolver: EnvResolverService,
    private readonly nixpacks: NixpacksBuilderService,
    private readonly railpack: RailpackBuilderService,
    private readonly staticSite: StaticSiteBuilderService,
    private readonly remote: RemoteDockerService,
    private readonly digests: ImageDigestService,
    private readonly swarmDeploy: SwarmDeployService,
    private readonly swarm: SwarmService,
    private readonly servers: ServerService,
    private readonly domainConflicts: DomainConflictService,
    private readonly certSync: CertificateSyncService,
  ) {}

  /**
   * Fire-and-forget; every path ends in `success` or `failed`. The single
   * choke point every creation path (build/webhook/auto-update/rollback/
   * config) already calls, so `deployment:created` fires exactly once
   * regardless of what queued it.
   */
  start(
    deployment: Deployment,
    app: Application,
    followRevert?: FollowRevert,
  ): void {
    this.events.emitCreated({
      deploymentId: deployment.id,
      applicationId: app.id,
      trigger: deployment.trigger,
      commitSha: deployment.commitSha,
      commitMessage: deployment.commitMessage,
      triggeredBy: deployment.triggeredBy,
    });
    void this.run(deployment, app, followRevert).catch((err) =>
      this.logger.error(`Deployment ${deployment.id} crashed: ${String(err)}`),
    );
  }

  private async run(
    deployment: Deployment,
    app: Application,
    followRevert?: FollowRevert,
  ): Promise<void> {
    const log = new DeploymentLog(deployment, this.applications, this.events);
    await log.note(triggerSummary(deployment));
    let baseline: DigestBaseline | undefined;
    try {
      if (deployment.kind === 'rollback' || deployment.kind === 'config') {
        await this.rollback(deployment, app, log);
        return;
      }

      let imageRef: string;
      if (app.sourceType === 'image') {
        imageRef = await this.pullSourceImage(app, log);
        // Baseline for the auto-update watcher: the registry's digest of what we just pulled.
        app.imageDigest = await this.digests
          .remoteDigest(app)
          .catch(() => null);
        app.imageCheckedAt = new Date();
        baseline = {
          imageRef,
          imageDigest: app.imageDigest,
          imageCheckedAt: app.imageCheckedAt,
        };
      } else {
        const { docker, registry } = await this.buildTargets(app);
        imageRef = await this.buildImage(app, app.gitBranch, {
          tag: deployment.id.slice(0, 12),
          docker,
          registry,
          log,
        });
      }
      deployment.imageRef = imageRef;

      await log.step('starting', `Starting container ${containerNameFor(app)}`);
      await this.replaceContainer(app, imageRef, log);

      await this.persistOutcome(app, 'running', imageRef, baseline);
      await this.retirePreviousDaemons(app, log);
      await log.finish('success', `Deployed ${imageRef}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A failed build/push leaves the previous container untouched, so only
      // mark the app as errored when the container itself was replaced.
      if (deployment.status === 'starting') {
        await this.recordFailure(app, log, baseline, err);
      }
      if (followRevert) {
        // The followed tag did not deploy: do not leave the broken tag configured.
        await revertFollowedTag(
          this.applications.repo,
          app.id,
          followRevert,
        ).catch((e: unknown) =>
          this.logger.warn(
            `Could not restore the image reference of ${app.name}: ${String(e)}`,
          ),
        );
      }
      await log.finish('failed', `ERROR: ${message}`, message);
    }
  }

  /**
   * `image` source: no build, no push — the target daemon pulls the
   * reference (with the chosen registry's credentials for private images).
   * Rollback still works: earlier deployments keep the ref they ran.
   */
  private async pullSourceImage(
    app: Application,
    log: BuildLog,
  ): Promise<string> {
    if (!app.imageRef) throw new Error('Application has no image reference');
    const docker = await this.remote.forServer(app.serverId);
    await log.step(
      'building',
      `Pulling ${app.imageRef}` +
        (app.imageRegistryId ? ' (authenticated)' : '') +
        (app.serverId ? ` on ${docker.engine.target}` : ''),
    );
    let auth: RegistryAuth | undefined;
    if (app.imageRegistryId) {
      const { registry, password } = await this.registries.findWithPassword(
        app.imageRegistryId,
      );
      if (password) log.redact(password);
      auth = {
        username: registry.username ?? '',
        password: password ?? '',
        serveraddress: registry.url,
      };
    }
    // Always pull so a mutable tag (`latest`) picks up the newest image.
    await docker.engine.pullImage(app.imageRef, auth);
    await log.flush();
    return app.imageRef;
  }

  /**
   * Builds (and, on the local host, pushes) the image for `branch` and returns
   * its reference. Shared by regular deployments and pull-request previews;
   * `log` receives steps/progress and redactions.
   */
  async buildImage(
    app: Application,
    branch: string,
    opts: {
      tag: string;
      docker: DockerHandle;
      registry: Registry | null;
      log: BuildLog;
      /** Image repository suffix, e.g. `-preview`; default none. */
      suffix?: string;
    },
  ): Promise<string> {
    const { docker, registry, log } = opts;
    const repoName = `${slugPart(app.project.name)}/${app.appName}${opts.suffix ?? ''}`;
    const imageName = registry
      ? `${registry.url}/${repoName}`
      : `aoox/${repoName}`;
    const imageRef = `${imageName}:${opts.tag}`;

    if (!app.gitUrl) throw new Error('Application has no git repository');
    // Build args are literal and reach the build output (an `echo $ARG`, a
    // failing script that prints its environment): mask them like env values.
    for (const v of envTextValuesToRedact(app.buildArgs)) log.redact(v);
    // Credentials live only in this local; the daemon strips userinfo from
    // its own error messages, and the log redacts the token defensively.
    let remote: string = app.gitUrl;
    if (app.gitCredentialId) {
      const { username, token } = await this.credentials.resolve(
        app.gitCredentialId,
      );
      remote = GitCredentialService.authenticateUrl(
        app.gitUrl,
        username,
        token,
      );
      log.redact(token);
    }

    await log.step(
      'building',
      `Building ${imageRef} from ${app.gitUrl}#${branch}` +
        (app.rootDirectory ? ` (root directory: ${app.rootDirectory})` : '') +
        (app.gitCredentialId ? ' (authenticated)' : '') +
        (app.buildType === 'nixpacks'
          ? ' with nixpacks'
          : app.buildType === 'railpack'
            ? ' with railpack'
            : app.buildType === 'static'
              ? ' as a static site'
              : '') +
        (app.serverId ? ` on ${docker.engine.target}` : ''),
    );
    // Build args are literal (no ${{...}} expansion): they end up in the
    // image history, which is pushed to the registry.
    const buildArgs = Object.fromEntries(parseEnvLines(app.buildArgs ?? ''));
    if (app.buildType === 'static') {
      await this.staticSite.build(
        {
          remote,
          branch,
          tag: imageRef,
          buildCommand: app.staticBuildCommand,
          outputDir: app.staticOutputDir,
          rootDirectory: app.rootDirectory,
          spa: app.staticSpa,
          nodeVersion: DEFAULT_NODE_VERSION,
        },
        (m) => log.progress(m),
        docker,
      );
    } else if (app.buildType === 'railpack') {
      // Railpack drives BuildKit, which lives in its own container on the
      // host; a per-server BuildKit is not in scope.
      if (app.serverId) {
        throw new Error(
          'Railpack builds run on the aoox host only; use Dockerfile or nixpacks for applications on a remote server',
        );
      }
      await this.railpack.build(
        {
          remote,
          branch,
          tag: imageRef,
          buildArgs,
          cacheKey: `${app.projectId}/${app.appName}`,
          rootDirectory: app.rootDirectory,
        },
        (m) => log.progress(m),
      );
    } else if (app.buildType === 'nixpacks') {
      // Helper container clones (credentials never leave it) and plans;
      // the daemon builds the generated Dockerfile from a tar context.
      await this.nixpacks.build(
        {
          remote,
          branch,
          tag: imageRef,
          buildArgs,
          rootDirectory: app.rootDirectory,
        },
        (m) => log.progress(m),
        docker,
      );
    } else {
      try {
        await docker.engine.buildFromGit(
          {
            // `#<branch>:<dir>` = git context with a subdirectory (Engine API).
            remote: `${remote}#${gitContextRef(branch, app.rootDirectory)}`,
            tag: imageRef,
            dockerfile: app.dockerfilePath || undefined,
            buildArgs,
          },
          (m) => log.progress(m),
        );
      } catch (err) {
        // The daemon reports a missing subdirectory as a raw `stat <tmp>/<dir>`
        // error that names its own temp folder; say what is actually wrong.
        const msg = err instanceof Error ? err.message : String(err);
        if (
          app.rootDirectory &&
          msg.endsWith(`/${app.rootDirectory}: no such file or directory`)
        ) {
          throw rootDirectoryError(app.rootDirectory);
        }
        throw err;
      }
    }
    await log.flush();

    if (registry) {
      await log.step('pushing', `Pushing ${imageRef}`);
      const { password } = await this.registries.findWithPassword(registry.id);
      await docker.engine.pushImage(
        imageName,
        opts.tag,
        {
          username: registry.username ?? '',
          password: password ?? '',
          serveraddress: registry.url,
        },
        (m) => log.progress(m),
      );
    } else {
      await log.step(
        'pushing',
        `Image kept on the server (no registry push for remote servers)`,
      );
    }
    await log.flush();
    return imageRef;
  }

  /** Resolves the target daemon and, on the local host, the registry to push to. */
  async buildTargets(
    app: Application,
  ): Promise<{ docker: DockerHandle; registry: Registry | null }> {
    // Remote servers build on their own daemon and keep the image there:
    // the self-hosted registry is only reachable from the aoox host.
    const docker = await this.remote.forServer(app.serverId);
    const registry = app.serverId
      ? null
      : await this.registries.findSelfHosted();
    if (!app.serverId && !registry) {
      throw new Error(
        'No self-hosted registry. Provision one on the Registry page first.',
      );
    }
    return { docker, registry };
  }

  /** Re-runs a previously pushed image; the daemon pulls it from the registry if needed. */
  private async rollback(
    deployment: Deployment,
    app: Application,
    log: DeploymentLog,
  ): Promise<void> {
    const imageRef = deployment.imageRef;
    if (!imageRef) throw new Error('Rollback target has no image');
    try {
      await log.step(
        'starting',
        deployment.kind === 'config'
          ? `Applying configuration with ${imageRef}`
          : `Rolling back to ${imageRef}`,
      );
      const docker = await this.remote.forServer(app.serverId);
      await docker.ensureImage(imageRef);
      await this.replaceContainer(app, imageRef, log);
      await this.persistOutcome(app, 'running', imageRef);
      await this.retirePreviousDaemons(app, log);
      await log.finish(
        'success',
        deployment.kind === 'config'
          ? `Configuration applied (${imageRef})`
          : `Rolled back to ${imageRef}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.recordFailure(app, log, undefined, err);
      await log.finish('failed', `ERROR: ${message}`, message);
    }
  }

  /**
   * The runner holds the `Application` it was queued with, which goes stale
   * while it runs (builds take minutes). `repo.save(app)` would diff that copy
   * against the row and silently revert whatever a concurrent PATCH changed,
   * so only the columns the runner owns are written: `status`, `currentImage`
   * and, for image sources, the auto-update baseline. The baseline is written
   * only while `imageRef` is still the one that was pulled; a PATCH that
   * changed it has already reset the digest for the new reference.
   * The in-memory copy is kept in step for the callers that read it.
   */
  private async persistOutcome(
    app: Application,
    status: ApplicationStatus,
    currentImage?: string,
    baseline?: DigestBaseline,
  ): Promise<void> {
    app.status = status;
    const patch: { status: ApplicationStatus; currentImage?: string } = {
      status,
    };
    if (currentImage !== undefined) {
      app.currentImage = currentImage;
      patch.currentImage = currentImage;
    }
    await this.applications.repo.update(app.id, patch);
    if (baseline) {
      await this.applications.repo.update(
        { id: app.id, imageRef: baseline.imageRef },
        {
          imageDigest: baseline.imageDigest,
          imageCheckedAt: baseline.imageCheckedAt,
        },
      );
    }
  }

  /**
   * Persists the application status after a deployment failed at the
   * `starting` step and says in the deployment log what that means for the
   * running version. Never throws.
   */
  private async recordFailure(
    app: Application,
    log: DeploymentLog,
    baseline?: DigestBaseline,
    err?: unknown,
  ): Promise<void> {
    const status = await this.statusAfterFailure(app);
    await this.persistOutcome(app, status, undefined, baseline).catch(
      () => undefined,
    );
    // The recovery already said so in the log.
    if (err instanceof RecoveredDeployError && status === 'running') return;
    await log
      .note(failureNote(status, !app.currentImage, isUnrecovered(err)))
      .catch(() => undefined);
  }

  /**
   * Status after a failed start, decided from what the daemon reports:
   * `running` only when something healthy still answers under the
   * application's name (blue/green keeps the old container; a failed swarm
   * update rolls back), otherwise `error`. A container that is not running,
   * or whose health check is failing or unfinished, is the new one that did
   * not come up (a plain replace removed the old one before creating it).
   */
  private async statusAfterFailure(
    app: Application,
  ): Promise<ApplicationStatus> {
    if (app.deployMode === 'service') {
      const svc = await this.swarmDeploy.status(app).catch(() => null);
      return svc && svc.running > 0 ? 'running' : 'error';
    }
    try {
      const docker = await this.remote.forServer(app.serverId);
      const found = await docker.findContainerByName(containerNameFor(app));
      if (!found) return 'error';
      const info = await docker.engine.inspectContainer(found.Id);
      if (!info?.State.Running) return 'error';
      const health = info.State.Health?.Status;
      return health === 'unhealthy' || health === 'starting'
        ? 'error'
        : 'running';
    } catch {
      return 'error';
    }
  }

  /**
   * Re-creates the running container with the current image so that runtime
   * config living on the container (proxy labels, ports, env) takes effect
   * without a rebuild. No-op when the app was never deployed.
   */
  async applyRuntimeConfig(app: Application): Promise<void> {
    if (!app.currentImage) return;
    await this.replaceContainer(app, app.currentImage);
    await this.retirePreviousDaemons(app);
  }

  /**
   * After a server move the app keeps serving from the old daemon (nothing is
   * recreated by the move). Once it runs on the new one, the containers it
   * left behind (`aoox-app-<name>`, `-next`, PR previews: all carry the
   * `aoox.application` label) are removed so their Traefik labels stop
   * serving the old routes. Best effort: a failure is logged and the daemon
   * stays recorded in `previous_daemons` for the next deploy; it never fails
   * the deployment. Costs one DB read when nothing is pending. Skipped when the
   * app was moved again while this ran (the copy held here is stale).
   */
  async retirePreviousDaemons(app: Application, log?: BuildLog): Promise<void> {
    try {
      const fresh = await this.applications.repo.findOne({
        where: { id: app.id },
        select: { id: true, serverId: true, previousDaemons: true },
      });
      if (!fresh || (fresh.serverId ?? null) !== (app.serverId ?? null)) {
        return;
      }
      const targets = pendingDaemons(fresh.previousDaemons, fresh.serverId);
      if (targets.length === 0) return;
      const done = new Set<string>();
      for (const key of targets) {
        const serverId = serverIdOf(key);
        try {
          const docker = await this.remote.forServer(serverId);
          await removeApplicationContainers(docker, app.id);
          done.add(key);
          await log
            ?.note?.(
              `Removed the previous containers of ${app.name} from ${serverId ? 'its former server' : 'the aoox host'}`,
            )
            .catch(() => undefined);
        } catch (err) {
          if (err instanceof NotFoundException) {
            done.add(key); // the server row is gone: nothing left to clean
            continue;
          }
          this.logger.warn(
            `Could not remove the old containers of ${app.appName} from ${key}: ${String(err)}`,
          );
        }
      }
      if (done.size > 0) {
        await this.applications.repo.update(app.id, {
          previousDaemons: fresh.previousDaemons.filter((k) => !done.has(k)),
        });
        // The retired daemons no longer need this app's certificate files
        // (they were kept while the old container served).
        const usedCertificate =
          (await this.applications.domains.count({
            where: { applicationId: app.id, certificateId: Not(IsNull()) },
          })) > 0;
        if (usedCertificate) {
          for (const key of done) {
            await this.certSync
              .syncServer(serverIdOf(key))
              .catch((err: unknown) =>
                this.logger.warn(
                  `Certificate cleanup on ${key} failed: ${String(err)}`,
                ),
              );
          }
        }
      }
    } catch (err) {
      this.logger.warn(
        `Old daemon cleanup for ${app.appName} failed: ${String(err)}`,
      );
    }
  }

  /**
   * Same as `applyRuntimeConfig`, but as a queued `config` deployment
   * (visible in the history, never blocks the request) — used for swarm
   * changes, whose rolling update can take minutes. 409 while one runs.
   */
  async queueRuntimeConfig(
    app: Application,
    actorEmail: string | null = null,
  ): Promise<Deployment | null> {
    if (!app.currentImage) return null;
    const inFlight = await this.applications.deployments.count({
      where: {
        applicationId: app.id,
        status: In(['queued', 'building', 'pushing', 'starting']),
      },
    });
    if (inFlight > 0) {
      throw new ConflictException('A deployment is already in progress');
    }
    const deployment = await this.applications.deployments.save(
      this.applications.deployments.create({
        applicationId: app.id,
        kind: 'config',
        imageRef: app.currentImage,
        status: 'queued',
        logs: '',
        trigger: 'manual',
        triggeredBy: actorEmail,
      }),
    );
    this.start(deployment, app);
    return deployment;
  }

  /**
   * Starts the new image and retires the previous container (if any).
   * With `healthcheckPath` the new container must report `healthy` first;
   * for domain-routed apps without a host port that happens blue/green:
   * `<name>-next` starts beside the old one (Traefik ignores it until
   * healthy, then load-balances both), the old one is removed and `-next`
   * is renamed — no request is dropped. A failed check removes `-next` and
   * leaves the old container serving. `override` lets a pull-request
   * preview run beside the app with its own container name, router and hosts.
   */
  async replaceContainer(
    app: Application,
    imageRef: string,
    log?: BuildLog,
    override?: {
      name: string;
      routerName: string;
      domains: { host: string; https: boolean }[];
      labels?: Record<string, string>;
      /** Previews never publish host ports. */
      hostPort: number | null;
    },
  ): Promise<string> {
    const name = override?.name ?? containerNameFor(app);
    // Env is resolved here (not at build) so project vars and database
    // references reflect the current state on every (re)create.
    if (!app.project) {
      app.project = (
        await this.applications.repo.findOneOrFail({
          where: { id: app.id },
          relations: { project: true },
        })
      ).project;
    }
    // Previews (override) run arbitrary PR code: no secret source for them.
    const { env, secrets } = await this.envResolver.resolve(app, {
      secretSource: !override,
      plainContainer: !!override,
    });
    for (const s of secrets) log?.redact(s);
    // Railpack's generated servers listen on $PORT (Railway's convention,
    // default 80), so hand them the container port the user configured
    // unless the app sets PORT itself.
    if (
      app.buildType === 'railpack' &&
      !env.some((e) => e.startsWith('PORT='))
    ) {
      env.push(`PORT=${app.containerPort}`);
    }
    const docker = await this.remote.forServer(app.serverId);
    // Explain a likely "Bad Gateway" up front; informational, never fails the deploy.
    if (log?.note) {
      const note = exposedPortsNote(
        (await readExposedPorts(docker.engine, imageRef)) ?? [],
        app.containerPort,
      );
      if (note) await log.note(note).catch(() => undefined);
    }
    const existing = await docker.findContainerByName(name);

    // Every app joins the proxy network so Traefik can reach it by name.
    await docker.ensureNetwork(APP_NETWORK);
    // Domains are routed by the proxy of whichever daemon runs the app:
    // the host's (env settings) or the server's own Traefik (server row).
    const domains: RoutedDomain[] = override
      ? override.domains
      : (
          await this.applications.domains.find({
            where: { applicationId: app.id },
          })
        ).map((d) => ({
          host: d.host,
          https: d.https,
          // Uploaded certificate: its router must not ask ACME for one.
          customCert: !!d.certificateId,
          // Operator middlewares (name@file) for this host.
          middlewares: d.middlewares ?? [],
          // DNS-01 certificate (honoured only if the proxy has the resolver).
          dns: dnsRouting(d.host, d.certMode),
        }));
    // Informational only: another container already routing one of these hosts
    // splits the traffic with this one. Never blocks the deploy.
    if (!override && log?.note && domains.length > 0) {
      const found = await this.domainConflicts.find(
        docker,
        app,
        domains.map((d) => d.host),
        !app.serverId,
      );
      for (const [host, list] of found) {
        for (const c of list) {
          await log
            .note(
              `Warning: ${host} is also routed by container ${c.containerName}${c.orphan ? ' (left over from a deleted app; remove it on the Docker page (Details))' : ''}. Both answer requests for it.`,
            )
            .catch(() => undefined);
        }
      }
    }
    let proxySettings = app.serverId
      ? proxySettingsOf(await this.servers.findOrFail(app.serverId))
      : this.proxy.localSettings;
    // Only ask the proxy whether it has the DNS-01 resolver when a host wants it
    // (the container is the truth: labels naming a missing resolver break TLS).
    if (domains.some((d) => d.dns)) {
      const dnsChallenge = await this.proxy.dnsChallengeActive(docker);
      if (!dnsChallenge) {
        this.logger.warn(
          `${app.appName}: a domain asks for DNS-01 but the proxy has no DNS resolver; using HTTP-01`,
        );
      }
      proxySettings = { ...proxySettings, dnsChallenge };
    }
    // Labels of an ACME https host name the `le` resolver; the running proxy
    // may predate the ACME email and have none (Traefik then serves its
    // default certificate). Recreated once when so; never fails the deploy.
    if (domains.some((d) => d.https && !d.customCert && !d.dns)) {
      await this.proxy
        .ensureAcmeResolver(docker, proxySettings)
        .then(async (recreated) => {
          if (recreated && log?.note) {
            await log
              .note(
                "The proxy was recreated to enable Let's Encrypt certificates (it was started before the ACME email was set); routed apps were unavailable for a few seconds.",
              )
              .catch(() => undefined);
          }
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `${app.appName}: could not check the proxy's ACME resolver: ${String(err)}`,
          ),
        );
    }
    const routerName = override?.routerName ?? app.appName;
    const hostPort = override ? override.hostPort : app.hostPort;
    // Previews never get the app's mounts: sharing its data volume with an
    // arbitrary PR branch would be a surprise, and file mounts are config
    // meant for the real deployment.
    const mounts = override
      ? []
      : await this.applications.mounts.find({
          where: { applicationId: app.id },
          order: { createdAt: 'ASC' },
        });
    const filesMountpoint = await prepareMounts(docker, app, mounts);

    const port = `${app.containerPort}/tcp`;
    const healthcheck = app.healthcheckPath
      ? healthcheckFor(app.containerPort, app.healthcheckPath)
      : undefined;
    const containerLabels = {
      'aoox.component': 'application',
      'aoox.application': app.id,
      'aoox.project': app.projectId,
      ...composeLabels(`app-${app.appName}`),
    };
    const proxyLabels = this.proxy.labelsFor(
      routerName,
      app.containerPort,
      domains,
      proxySettings,
      // Previews are short-lived and never swapped blue/green.
      { retry: !override },
    );

    if (app.deployMode === 'service' && !override) {
      if (app.serverId) {
        throw new Error(
          'Swarm services run on the aoox host only; move the app off the remote server or use container mode',
        );
      }
      const spec = serviceSpecFor({
        name,
        image: imageRef,
        env,
        serviceLabels: proxyLabels,
        containerLabels,
        binds: bindsFor(app, mounts, filesMountpoint),
        healthcheck,
        limits: resourceLimits(app.cpuMillicores, app.memoryMb),
        replicas: app.replicas,
        containerPort: app.containerPort,
        hostPort,
        network: SWARM_NETWORK,
        logConfig: this.docker.logConfig,
        // Volumes and file mounts exist on this daemon only: pin such apps
        // here; otherwise honour the chosen node (null = anywhere).
        constraints: await this.placementFor(app, mounts.length > 0),
        update: {
          parallelism: app.updateParallelism,
          delaySeconds: app.updateDelaySeconds,
          order: app.updateOrder,
        },
      });
      return this.swarmDeploy.deploy(
        app,
        spec,
        await this.registryAuthFor(app, imageRef),
        log,
      );
    }
    // Switched back from service mode: the service must go before its
    // replacement container binds the same port / volumes.
    if (!override) await this.swarmDeploy.remove(app).catch(() => undefined);

    // Two containers cannot publish the same host port, so blue/green is
    // only possible when traffic arrives through the proxy.
    const blueGreen = !!healthcheck && !hostPort && !override && !!existing;
    const createName = blueGreen ? `${name}-next` : name;
    if (blueGreen) {
      // A `-next` left over from a crashed deploy must not shadow this one.
      const stale = await docker.findContainerByName(createName);
      if (stale) await docker.engine.removeContainer(stale.Id, true);
    } else if (existing) {
      await docker.engine.removeContainer(existing.Id, true);
    }
    let createdId: string | undefined;
    try {
      createdId = await docker.engine.createContainer(
        {
          Image: imageRef,
          Env: env,
          Healthcheck: healthcheck,
          Labels: {
            ...containerLabels,
            ...proxyLabels,
            ...override?.labels,
          },
          ExposedPorts: { [port]: {} },
          HostConfig: {
            RestartPolicy: { Name: 'unless-stopped' },
            LogConfig: this.docker.logConfig,
            NetworkMode: APP_NETWORK,
            PortBindings: hostPort
              ? { [port]: [hostPortBinding(hostPort, app.hostPortBind)] }
              : {},
            Binds: bindsFor(app, mounts, filesMountpoint),
            ...resourceLimits(app.cpuMillicores, app.memoryMb),
          },
        },
        createName,
      );
      // The probe runs through /bin/sh: say so up front when the image has none
      // (informational; the health result still decides).
      if (
        healthcheck &&
        log?.note &&
        (await this.lacksShell(docker, createdId))
      ) {
        await log.note(NO_SHELL_NOTE).catch(() => undefined);
      }
      await startWithPortRetry(
        () => docker.engine.startContainer(createdId as string),
        hostPort,
      );
      if (healthcheck) {
        await log?.step(
          'starting',
          `Waiting for health check at ${app.healthcheckPath}${blueGreen ? ' (old container keeps serving)' : ''}`,
        );
        await this.waitHealthy(docker, createdId, {
          port: app.containerPort,
          path: app.healthcheckPath as string,
        });
      }
    } catch (err) {
      // Whatever came up is not serving a working version: never leave it
      // answering (a plain replace used to keep the broken container up).
      if (!override) await this.removeFailed(docker, createdId, createName);
      if (!blueGreen && existing && !override) {
        throw await this.recoverPrevious(app, imageRef, log, err);
      }
      throw err;
    }
    const id = createdId;
    if (healthcheck) {
      if (blueGreen && existing) {
        // Traefik learns about the healthy container from a Docker event a
        // moment later; give it time to add the server before the old one goes.
        await new Promise((r) => setTimeout(r, this.proxySettleMs));
        // Stop the old container gracefully right away. A stopping process
        // closes its listener, so new connections are refused at once and the
        // router `retry` middleware re-sends them to `-next`; the `die` event
        // then makes the docker provider drop the server. (Detaching it from
        // the proxy network first does NOT help: the provider ignores network
        // events, keeps the server in the pool and dials to its vanished IP
        // hang until the dial timeout.)
        await docker.engine
          .stopContainer(existing.Id, this.oldContainerStopSeconds)
          .catch((err: unknown) =>
            this.logger.warn(
              `Could not stop the old container gracefully: ${String(err)}`,
            ),
          );
        await docker.engine.removeContainer(existing.Id, true);
        await docker.engine.renameContainer(id, name);
      }
      await log?.step('starting', 'Health check passed');
    }
    return id;
  }

  private async placementFor(
    app: Application,
    hasMounts: boolean,
  ): Promise<string[]> {
    const out: string[] = [];
    if (hasMounts) {
      const local = await this.swarm.localNodeId();
      if (local) out.push(`node.id==${local}`);
    } else if (app.swarmNodeId) {
      out.push(`node.id==${app.swarmNodeId}`);
    }
    if (app.swarmConstraint) out.push(app.swarmConstraint);
    return out;
  }

  /**
   * Credentials the daemon needs to resolve `imageRef` when creating a
   * service (swarm records the image digest from the registry): the
   * self-hosted registry for built images, the app's registry for pulled ones.
   */
  private async registryAuthFor(
    app: Application,
    imageRef: string,
  ): Promise<RegistryAuth | undefined> {
    const id =
      app.sourceType === 'image'
        ? app.imageRegistryId
        : ((await this.registries.findSelfHosted())?.id ?? null);
    if (!id) return undefined;
    const { registry, password } = await this.registries.findWithPassword(id);
    if (!imageRef.startsWith(registry.url)) return undefined;
    return {
      username: registry.username ?? '',
      password: password ?? '',
      serveraddress: registry.url,
    };
  }

  /** Poll interval for waitHealthy; tests shorten it. */
  healthPollMs = 2000;
  /** Grace for the proxy to pick up the new container before the old one is removed. */
  proxySettleMs = 3000;
  /** SIGTERM grace for the old container of a blue/green swap. */
  oldContainerStopSeconds = 10;

  /**
   * True only when the daemon positively says `/bin/sh` is absent in the
   * created (not started) container. Capped at 3 s; any doubt (error, timeout,
   * no answer) is false, so a deploy is never blocked or warned by a guess.
   */
  private async lacksShell(docker: DockerHandle, id: string): Promise<boolean> {
    try {
      const found = await Promise.race([
        docker.engine.containerPathExists(id, '/bin/sh'),
        new Promise<null>((r) => setTimeout(() => r(null), 3000).unref()),
      ]);
      return found === false;
    } catch {
      return false;
    }
  }

  /** Removes a container that came up wrong (by id, else by its name). Never throws. */
  private async removeFailed(
    docker: DockerHandle,
    id: string | undefined,
    name: string,
  ): Promise<void> {
    try {
      const target = id ?? (await docker.findContainerByName(name))?.Id;
      if (target) await docker.engine.removeContainer(target, true);
    } catch (err) {
      this.logger.warn(
        `${name}: could not remove the failed container: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * A plain replace (no blue/green: host port or no health check) removed the
   * old container before the new one failed. The failed one is already gone;
   * put the previous image back from `currentImage` through the same
   * `replaceContainer` path (resolved env, mounts, ports, labels), no build.
   * Returns the error to throw: a `RecoveredDeployError` when the previous
   * version serves again (the deployment still failed), else the original.
   */
  private async recoverPrevious(
    app: Application,
    failedRef: string,
    log: BuildLog | undefined,
    cause: unknown,
  ): Promise<unknown> {
    const note = (line: string) => log?.note?.(line).catch(() => undefined);
    const previous = app.currentImage;
    if (!previous) {
      await note(
        'There is no previous image to roll back to (first deployment). The failed container was removed; nothing is running.',
      );
      return cause;
    }
    if (previous === failedRef) {
      await note(
        'The failed container was removed. The previous image is the one that just failed, so there is nothing else to roll back to; nothing is running.',
      );
      return cause;
    }
    await note(
      `Recreating the previous image ${previous}: the old container was already removed, so the port is unavailable for a moment.`,
    );
    try {
      await this.replaceContainer(app, previous, log);
    } catch (err) {
      await note(
        `Could not restore the previous image ${previous}: ${err instanceof Error ? err.message : String(err)}. Nothing is running; the application is marked as errored.`,
      );
      return markUnrecovered(cause);
    }
    await note(
      `Rolled back to the previous image ${previous}; the application keeps running.`,
    );
    return new RecoveredDeployError(
      cause instanceof Error ? cause.message : String(cause),
    );
  }

  /** Polls Docker's own health status; rejects with a short, accurate reason. */
  private async waitHealthy(
    docker: DockerHandle,
    id: string,
    ctx: { port: number; path: string },
  ): Promise<void> {
    const deadline = Date.now() + HEALTHCHECK_WAIT_MS;
    let last: { ExitCode: number; Output: string } | undefined;
    let unhealthy = false;
    while (Date.now() < deadline) {
      const c = await docker.engine.inspectContainer(id);
      const health = c?.State.Health;
      if (!c || !c.State.Running) {
        throw new Error(
          `Container exited with code ${c?.State.ExitCode ?? '?'} before becoming healthy`,
        );
      }
      if (health?.Status === 'healthy') return;
      last = health?.Log?.at(-1) ?? last;
      // Docker could not even start the probe: no retry will change that.
      if (last && isMissingShell(last.ExitCode, last.Output)) {
        unhealthy = true;
        break;
      }
      if (health?.Status === 'unhealthy') {
        unhealthy = true;
        break;
      }
      await new Promise((r) => setTimeout(r, this.healthPollMs));
    }
    throw new Error(
      `Health check ${unhealthy ? 'failed' : 'timed out'}` +
        (last
          ? `: ${describeHealthFailure(last.ExitCode, last.Output, ctx)} (probe exit ${last.ExitCode})`
          : ''),
    );
  }
}

/**
 * Thrown by `replaceContainer` when the new version failed but the previous
 * image was put back and serves again. The deployment is still `failed`.
 */
export class RecoveredDeployError extends Error {}

/** Errors whose plain-replace recovery was attempted and failed. */
const unrecovered = new WeakSet<object>();

function markUnrecovered(err: unknown): unknown {
  if (typeof err === 'object' && err !== null) unrecovered.add(err);
  return err;
}

function isUnrecovered(err: unknown): boolean {
  return typeof err === 'object' && err !== null && unrecovered.has(err);
}

/**
 * Last line of the log after a failed start, matched to what actually
 * happened: something still serves, this was the first deployment, the
 * previous version could not be put back, or the previous container was
 * replaced by the failing one.
 */
export function failureNote(
  status: ApplicationStatus,
  firstDeployment: boolean,
  recoveryFailed: boolean,
): string {
  if (status === 'running') {
    return 'The previous version is still serving; the application stays running.';
  }
  if (firstDeployment) {
    return 'This was the first deployment, so no previous version exists; nothing is running. The application is marked as errored; fix the problem and deploy again.';
  }
  if (recoveryFailed) {
    return 'No container is serving: the previous version could not be restored (see above). The application is marked as errored; fix the problem and deploy again.';
  }
  return 'No container is serving: the previous container was already replaced and the new one failed. The application is marked as errored; fix the problem and deploy again.';
}

/** Auto-update baseline recorded after pulling an `image` source. */
interface DigestBaseline {
  imageRef: string;
  imageDigest: string | null;
  imageCheckedAt: Date;
}

/** What the runner needs from a log sink (deployment row or preview row). */
export interface BuildLog {
  redact(secret: string): void;
  step(status: DeploymentStatus, line: string): Promise<void>;
  progress(m: BuildProgress): void;
  flush(force?: boolean): Promise<void>;
  /** Informational line that does not change the status (optional sinks). */
  note?(line: string): Promise<void>;
}

/** Buffers progress lines and persists them to the deployment row in batches. */
export class DeploymentLog implements BuildLog {
  private buffer = '';
  private lastFlush = 0;
  private readonly redactor = new Redactor();
  private readonly stream = new StreamRedactor(this.redactor);

  constructor(
    private readonly deployment: Deployment,
    private readonly applications: ApplicationService,
    private readonly events: DeploymentEventsService,
  ) {}

  /** Registers a secret that must never appear in persisted or streamed logs. */
  redact(secret: string): void {
    this.redactor.add(secret);
  }

  /** Appends text: emitted live immediately, persisted in batches. */
  private append(raw: string): void {
    this.emit(this.stream.push(raw));
  }

  /** Releases text held back because it might have been the start of a secret. */
  private drain(): void {
    this.emit(this.stream.flush());
  }

  private emit(chunk: string): void {
    if (!chunk) return;
    this.buffer += chunk;
    this.events.emitLog({
      deploymentId: this.deployment.id,
      applicationId: this.deployment.applicationId,
      chunk,
    });
  }

  private setStatus(status: DeploymentStatus): void {
    const now = new Date();
    this.deployment.status = status;
    this.deployment.stepTimes = recordStep(
      this.deployment.stepTimes,
      status,
      now,
    );
    this.events.emitStatus({
      deploymentId: this.deployment.id,
      applicationId: this.deployment.applicationId,
      status,
      at: now.toISOString(),
    });
  }

  async step(status: DeploymentStatus, line: string): Promise<void> {
    this.drain();
    this.setStatus(status);
    this.append(`\n==> ${line}\n`);
    await this.flush(true);
  }

  /** Like `step`, but doesn't change status — for informational lines. */
  async note(line: string): Promise<void> {
    this.append(`==> ${line}\n`);
    await this.flush(true);
  }

  progress(m: BuildProgress): void {
    if (m.stream) this.append(m.stream);
    else if (m.status && !m.progress) {
      this.append(m.id ? `${m.id}: ${m.status}\n` : `${m.status}\n`);
    }
    if (Date.now() - this.lastFlush > 1000) void this.flush();
  }

  async flush(force = false): Promise<void> {
    if (!this.buffer && !force) return;
    this.deployment.logs += this.buffer;
    this.buffer = '';
    this.lastFlush = Date.now();
    await this.applications.deployments.save(this.deployment);
  }

  async finish(
    status: DeploymentStatus,
    line: string,
    errorMessage: string | null = null,
  ): Promise<void> {
    this.deployment.errorMessage =
      errorMessage === null ? null : this.redactor.apply(errorMessage);
    this.deployment.finishedAt = new Date();
    this.append(`\n${line}\n`);
    this.drain();
    // Persist before announcing the terminal status so subscribers that
    // re-read the row on "finished" see the complete log.
    this.deployment.status = status;
    await this.flush(true);
    this.setStatus(status);
  }
}
