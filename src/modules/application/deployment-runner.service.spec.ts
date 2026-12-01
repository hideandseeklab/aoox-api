import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CertificateSyncService } from '../certificate/certificate-sync.service';
import { DomainConflictService } from '../domain-conflict/domain-conflict.service';
import { DockerService } from '../docker/docker.service';
import { RegistryService } from '../registry/registry.service';
import { Application } from './application.entity';
import { ApplicationService } from './application.service';
import { Deployment } from './deployment.entity';
import { GitCredentialService } from '../git-credential/git-credential.service';
import { DeploymentEventsService } from './deployment-events.service';
import { ProxyService } from '../proxy/proxy.service';
import { RemoteDockerService } from '../server/remote-docker.service';
import { ImageDigestService } from './image-digest.service';
import { RailpackBuilderService } from './railpack-builder.service';
import { SwarmDeployService } from './swarm-deploy.service';
import { SwarmService } from '../swarm/swarm.service';
import { ServerService } from '../server/server.service';
import { EnvResolverService, parseEnvLines } from './env-resolver.service';
import { NixpacksBuilderService } from './nixpacks-builder.service';
import { StaticSiteBuilderService } from './static-site-builder.service';
import { SecretSourceError } from '../secret-source/infisical.client';
import {
  DeploymentRunnerService,
  failureNote,
} from './deployment-runner.service';

const nixpacksBuild = jest
  .fn<Promise<void>, unknown[]>()
  .mockResolvedValue(undefined);

/** Proxy double: records the domains each container's labels are built from. */
const labelsFor = jest.fn().mockReturnValue({});
const ensureAcmeResolver = jest.fn().mockResolvedValue(false);

/** Env resolution double: records the options so previews can be checked. */
const envResolve = jest
  .fn<
    Promise<{ env: string[]; secrets: string[] }>,
    [Application, { secretSource?: boolean }?]
  >()
  .mockImplementation((a) =>
    Promise.resolve({
      env: parseEnvLines(a.env).map(([k, v]) => `${k}=${v}`),
      secrets: [],
    }),
  );

import type { FollowRevert } from './follow-revert';

describe('DeploymentRunnerService', () => {
  const engine = {
    inspectImage: jest.fn().mockResolvedValue({}),
    pullImage: jest.fn(),
    buildFromGit: jest.fn(),
    pushImage: jest.fn(),
    createContainer: jest.fn().mockResolvedValue('cid'),
    startContainer: jest.fn(),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    renameContainer: jest.fn(),
    inspectContainer: jest.fn(),
    containerPathExists: jest.fn().mockResolvedValue(true),
    stopContainer: jest.fn().mockResolvedValue(undefined),
    listContainers: jest.fn().mockResolvedValue([]),
  };
  const docker = {
    engine,
    ensureImage: jest.fn(),
    ensureNetwork: jest.fn(),
    findContainerByName: jest.fn().mockResolvedValue(null),
  };
  const servers = {
    findOrFail: jest.fn().mockResolvedValue({
      id: 'srv1',
      proxyHttpPort: 80,
      proxyHttpsPort: 443,
      acmeEmail: null,
      acmeStaging: false,
    }),
  };
  const registries = {
    findSelfHosted: jest.fn(),
    findWithPassword: jest.fn().mockResolvedValue({ password: 'pw' }),
  };
  const saved: Deployment[] = [];
  /** The application row as the database has it (what a PATCH edits). */
  let dbRow: Record<string, unknown> = {};
  const applications = {
    repo: {
      findOne: jest.fn(() => Promise.resolve({ ...dbRow })),
      save: jest.fn((a: Application) => Promise.resolve(a)),
      update: jest.fn(
        (
          criteria: string | Record<string, unknown>,
          patch: Record<string, unknown>,
        ) => {
          const where =
            typeof criteria === 'string' ? { id: criteria } : criteria;
          if (Object.entries(where).every(([k, v]) => dbRow[k] === v)) {
            Object.assign(dbRow, patch);
          }
          return Promise.resolve();
        },
      ),
    },
    deployments: {
      save: jest.fn((d: Deployment) => {
        saved.push({ ...d });
        return Promise.resolve(d);
      }),
    },
    domains: {
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
    mounts: { find: jest.fn().mockResolvedValue([]) },
  };

  /** Separate engine double standing in for a remote server's daemon. */
  const remoteEngine = {
    buildFromGit: jest.fn().mockResolvedValue(undefined),
    pushImage: jest.fn().mockResolvedValue(undefined),
    createContainer: jest.fn().mockResolvedValue('rc1'),
    startContainer: jest.fn().mockResolvedValue(undefined),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    listContainers: jest.fn().mockResolvedValue([]),
    target: 'ssh://deploy@vps:22',
  };
  const remoteDocker = {
    engine: remoteEngine,
    findContainerByName: jest.fn().mockResolvedValue(null),
    ensureNetwork: jest.fn().mockResolvedValue(undefined),
    ensureImage: jest.fn().mockResolvedValue(undefined),
  };

  const certSync = { syncServer: jest.fn().mockResolvedValue({}) };
  let runner: DeploymentRunnerService;
  const app = () =>
    ({
      id: 'app1',
      projectId: 'p1',
      appName: 'web-abc123',
      gitUrl: 'https://example.com/repo.git',
      gitBranch: 'main',
      dockerfilePath: 'Dockerfile',
      containerPort: 3000,
      hostPort: 8080,
      env: 'A=1\n# c\nB=2\nnot-a-pair',
      status: 'running',
      project: { name: 'My Project!' },
    }) as unknown as Application;
  const deployment = () =>
    ({ id: 'deadbeefcafe-0000', status: 'queued', logs: '' }) as Deployment;

  /** start() is fire-and-forget; wait until the row reaches a terminal state. */
  const runAndWait = async (
    d: Deployment,
    a: Application,
    followRevert?: FollowRevert,
  ) => {
    runner.start(d, a, followRevert);
    // Wall-clock deadline, not a tick count: the runner sleeps on real timers
    // (health polls, proxy settle), which a busy CI runner can delay.
    const deadline = Date.now() + 5000;
    while (!['success', 'failed'].includes(d.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1));
    }
    return d;
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    saved.length = 0;
    dbRow = {
      id: 'app1',
      name: 'Original',
      healthcheckPath: null,
      ignoreErrorLogs: false,
      previewsEnabled: false,
      imageRef: null,
      imageDigest: null,
      status: 'running',
      currentImage: null,
      serverId: null,
      previousDaemons: [],
    };
    registries.findSelfHosted.mockResolvedValue({
      id: 'r1',
      url: 'localhost:5000',
      username: 'aoox',
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        DeploymentRunnerService,
        { provide: DockerService, useValue: docker },
        {
          provide: RemoteDockerService,
          useValue: {
            forServer: (id: string | null) =>
              Promise.resolve(id ? remoteDocker : docker),
          },
        },
        { provide: ServerService, useValue: servers },
        {
          provide: DomainConflictService,
          useValue: { find: () => Promise.resolve(new Map()) },
        },
        {
          provide: RailpackBuilderService,
          useValue: { build: jest.fn() },
        },
        {
          provide: SwarmDeployService,
          useValue: { remove: () => Promise.resolve() },
        },
        {
          provide: SwarmService,
          useValue: { localNodeId: () => Promise.resolve(null) },
        },
        {
          provide: ImageDigestService,
          useValue: { remoteDigest: () => Promise.resolve(null) },
        },
        { provide: RegistryService, useValue: registries },
        { provide: ApplicationService, useValue: applications },
        {
          provide: DeploymentEventsService,
          useValue: {
            emitLog: jest.fn(),
            emitStatus: jest.fn(),
            emitCreated: jest.fn(),
          },
        },
        {
          provide: GitCredentialService,
          useValue: {
            resolve: jest
              .fn()
              .mockResolvedValue({ username: 'u', token: 'SECRET-TOKEN' }),
          },
        },
        { provide: CertificateSyncService, useValue: certSync },
        { provide: ProxyService, useValue: { labelsFor, ensureAcmeResolver } },
        { provide: NixpacksBuilderService, useValue: { build: nixpacksBuild } },
        { provide: StaticSiteBuilderService, useValue: { build: jest.fn() } },
        {
          provide: EnvResolverService,
          useValue: {
            resolve: envResolve,
          },
        },
      ],
    }).compile();
    runner = moduleRef.get(DeploymentRunnerService);
  });

  it('builds, pushes and starts with a registry-scoped image ref', async () => {
    const a = app();
    const d = await runAndWait(deployment(), a);
    expect(d.status).toBe('success');
    expect(d.imageRef).toBe(
      'localhost:5000/my-project/web-abc123:deadbeefcafe',
    );
    expect(engine.buildFromGit).toHaveBeenCalledWith(
      expect.objectContaining({
        remote: 'https://example.com/repo.git#main',
        tag: d.imageRef,
      }),
      expect.any(Function),
    );
    expect(engine.pushImage).toHaveBeenCalledWith(
      'localhost:5000/my-project/web-abc123',
      'deadbeefcafe',
      {
        username: 'aoox',
        password: 'pw',
        serveraddress: 'localhost:5000',
      },
      expect.any(Function),
    );
    const [body, name] = engine.createContainer.mock.calls[0] as [
      { Env: string[]; HostConfig: { PortBindings: Record<string, unknown> } },
      string,
    ];
    expect(name).toBe('aoox-app-web-abc123');
    expect(body.Env).toEqual(['A=1', 'B=2']);
    expect(body.HostConfig.PortBindings).toEqual({
      '3000/tcp': [{ HostPort: '8080' }],
    });
    expect(a.status).toBe('running');
    expect(a.currentImage).toBe(d.imageRef);
  });

  describe('concurrent settings change (PATCH while deploying)', () => {
    /** Simulates PATCH /applications/:id landing while the container is created. */
    const patchMidDeploy = () =>
      engine.createContainer.mockImplementationOnce(() => {
        Object.assign(dbRow, {
          name: 'Renamed',
          healthcheckPath: '/health',
          ignoreErrorLogs: true,
          previewsEnabled: true,
        });
        return Promise.resolve('cid');
      });

    it('keeps the PATCH and still records status and currentImage on success', async () => {
      patchMidDeploy();
      const d = await runAndWait(deployment(), app());
      expect(d.status).toBe('success');
      expect(dbRow).toMatchObject({
        name: 'Renamed',
        healthcheckPath: '/health',
        ignoreErrorLogs: true,
        previewsEnabled: true,
        status: 'running',
        currentImage: d.imageRef,
      });
      // A whole-entity save would diff the stale copy and revert the PATCH.
      expect(applications.repo.save).not.toHaveBeenCalled();
    });

    it('keeps the PATCH when the deployment fails after the container was replaced', async () => {
      patchMidDeploy();
      engine.startContainer.mockRejectedValueOnce(new Error('boom'));
      const d = await runAndWait(deployment(), app());
      expect(d.status).toBe('failed');
      expect(dbRow).toMatchObject({ name: 'Renamed', status: 'error' });
      expect(applications.repo.save).not.toHaveBeenCalled();
    });

    it('keeps the PATCH on rollback and config deployments', async () => {
      patchMidDeploy();
      const d = {
        ...deployment(),
        kind: 'rollback',
        imageRef: 'localhost:5000/p/x:old',
      } as Deployment;
      await runAndWait(d, app());
      expect(d.status).toBe('success');
      expect(dbRow).toMatchObject({
        name: 'Renamed',
        currentImage: 'localhost:5000/p/x:old',
      });
      expect(applications.repo.save).not.toHaveBeenCalled();
    });

    it('records the image digest baseline for an image source', async () => {
      const digests = (
        runner as unknown as { digests: { remoteDigest: jest.Mock } }
      ).digests;
      digests.remoteDigest = jest.fn().mockResolvedValue('sha256:abc');
      dbRow.imageRef = 'nginx:alpine';
      const a = { ...app(), sourceType: 'image', imageRef: 'nginx:alpine' };
      await runAndWait(deployment(), a as unknown as Application);
      expect(dbRow).toMatchObject({
        imageDigest: 'sha256:abc',
        currentImage: 'nginx:alpine',
      });
    });

    it('does not write a digest baseline over an imageRef changed meanwhile', async () => {
      const digests = (
        runner as unknown as { digests: { remoteDigest: jest.Mock } }
      ).digests;
      digests.remoteDigest = jest.fn().mockImplementation(() => {
        // PATCH changed the reference (and reset the digest) during the pull.
        Object.assign(dbRow, { imageRef: 'nginx:1.27', imageDigest: null });
        return Promise.resolve('sha256:old');
      });
      dbRow.imageRef = 'nginx:alpine';
      const a = { ...app(), sourceType: 'image', imageRef: 'nginx:alpine' };
      const d = await runAndWait(deployment(), a as unknown as Application);
      expect(d.status).toBe('success');
      expect(dbRow.imageDigest).toBeNull();
      expect(dbRow.imageRef).toBe('nginx:1.27');
    });
  });

  describe('auto-follow revert', () => {
    const revert: FollowRevert = {
      followedRef: 'nginx:1.1.1',
      previousRef: 'nginx:1.1.0',
      previousDigest: 'sha256:old',
    };
    const followedApp = () =>
      ({
        ...app(),
        sourceType: 'image',
        imageRef: 'nginx:1.1.1',
      }) as unknown as Application;

    it('puts the previous imageRef back when the pull fails', async () => {
      dbRow.imageRef = 'nginx:1.1.1';
      dbRow.autoUpdateLastTag = '1.1.1';
      engine.pullImage.mockRejectedValueOnce(new Error('manifest unknown'));
      const d = await runAndWait(deployment(), followedApp(), revert);
      expect(d.status).toBe('failed');
      expect(dbRow).toMatchObject({
        imageRef: 'nginx:1.1.0',
        imageDigest: 'sha256:old',
        // the no-retry guard stays
        autoUpdateLastTag: '1.1.1',
      });
    });

    it('puts it back when the container fails to start', async () => {
      dbRow.imageRef = 'nginx:1.1.1';
      engine.startContainer.mockRejectedValueOnce(new Error('boom'));
      const d = await runAndWait(deployment(), followedApp(), revert);
      expect(d.status).toBe('failed');
      expect(dbRow.imageRef).toBe('nginx:1.1.0');
    });

    it('a user change of imageRef in the meantime wins', async () => {
      dbRow.imageRef = 'nginx:1.5.0';
      engine.pullImage.mockRejectedValueOnce(new Error('manifest unknown'));
      await runAndWait(deployment(), followedApp(), revert);
      expect(dbRow.imageRef).toBe('nginx:1.5.0');
    });

    it('leaves imageRef on the new tag when the deployment succeeds', async () => {
      dbRow.imageRef = 'nginx:1.1.1';
      const d = await runAndWait(deployment(), followedApp(), revert);
      expect(d.status).toBe('success');
      expect(dbRow.imageRef).toBe('nginx:1.1.1');
    });

    it('a failed manual or other deployment (no revert info) changes nothing', async () => {
      dbRow.imageRef = 'nginx:1.1.1';
      engine.pullImage.mockRejectedValueOnce(new Error('manifest unknown'));
      await runAndWait(deployment(), followedApp());
      expect(dbRow.imageRef).toBe('nginx:1.1.1');
    });
  });

  it('fails without a self-hosted registry and keeps the app status', async () => {
    registries.findSelfHosted.mockResolvedValue(null);
    const a = app();
    const d = await runAndWait(deployment(), a);
    expect(d.status).toBe('failed');
    expect(d.errorMessage).toMatch(/registry/i);
    expect(a.status).toBe('running');
    expect(engine.buildFromGit).not.toHaveBeenCalled();
  });

  it('records build errors as failed without touching the running container', async () => {
    engine.buildFromGit.mockRejectedValueOnce(
      new Error('couldn’t find remote ref'),
    );
    const a = app();
    const d = await runAndWait(deployment(), a);
    expect(d.status).toBe('failed');
    expect(d.logs).toContain('ERROR: couldn’t find remote ref');
    expect(d.finishedAt).toBeInstanceOf(Date);
    expect(engine.removeContainer).not.toHaveBeenCalled();
    expect(a.status).toBe('running');
  });

  it('marks the app errored when starting the new container fails', async () => {
    engine.startContainer.mockRejectedValueOnce(new Error('port in use'));
    const a = app();
    const d = await runAndWait(deployment(), a);
    expect(d.status).toBe('failed');
    expect(a.status).toBe('error');
  });

  describe('health check', () => {
    beforeEach(() => {
      runner.healthPollMs = 0;
      runner.proxySettleMs = 0;
    });
    const healthy = (status: string, output = '') => ({
      State: {
        Running: true,
        ExitCode: 0,
        Health: { Status: status, Log: [{ ExitCode: 1, Output: output }] },
      },
    });

    it('swaps blue/green for a domain-routed app: -next first, old removed, then renamed', async () => {
      docker.findContainerByName.mockImplementation((n: string) =>
        Promise.resolve(n === 'aoox-app-web-abc123' ? { Id: 'old' } : null),
      );
      engine.inspectContainer
        .mockResolvedValueOnce(healthy('starting'))
        .mockResolvedValueOnce(healthy('healthy'));
      const a = {
        ...app(),
        hostPort: null,
        healthcheckPath: '/health',
      } as Application;
      const d = await runAndWait(deployment(), a);
      expect(d.status).toBe('success');
      const [body, name] = engine.createContainer.mock.calls.at(-1) as [
        { Healthcheck?: { Test: string[] } },
        string,
      ];
      expect(name).toBe('aoox-app-web-abc123-next');
      expect(body.Healthcheck?.Test[1]).toContain(
        'http://127.0.0.1:3000/health',
      );
      // Old container outlives the health wait, then is replaced by the rename.
      expect(engine.removeContainer).toHaveBeenCalledWith('old', true);
      expect(engine.renameContainer).toHaveBeenCalledWith(
        'cid',
        'aoox-app-web-abc123',
      );
      // The old container is stopped gracefully (in-flight requests finish)
      // before it is removed, and the routers carry the retry middleware.
      expect(engine.stopContainer).toHaveBeenCalledWith('old', 10);
      // Sequence: -next created/started -> health -> stop old -> remove -> rename.
      const order = (fn: jest.Mock) =>
        fn.mock.invocationCallOrder.at(-1) as number;
      expect(order(engine.startContainer)).toBeLessThan(
        order(engine.inspectContainer),
      );
      expect(order(engine.inspectContainer)).toBeLessThan(
        order(engine.stopContainer),
      );
      expect(order(engine.stopContainer)).toBeLessThan(
        order(engine.removeContainer),
      );
      expect(order(engine.removeContainer)).toBeLessThan(
        order(engine.renameContainer),
      );
      expect(labelsFor).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.any(Array),
        undefined,
        { retry: true },
      );
      expect(d.logs).toContain('Health check passed');
      docker.findContainerByName.mockResolvedValue(null);
    });

    it('a failed graceful stop is only logged: the old container is still removed', async () => {
      docker.findContainerByName.mockImplementation((n: string) =>
        Promise.resolve(n === 'aoox-app-web-abc123' ? { Id: 'old' } : null),
      );
      engine.inspectContainer.mockResolvedValue(healthy('healthy'));
      engine.stopContainer.mockRejectedValueOnce(new Error('boom'));
      const d = await runAndWait(deployment(), {
        ...app(),
        hostPort: null,
        healthcheckPath: '/health',
      });
      expect(d.status).toBe('success');
      expect(engine.removeContainer).toHaveBeenCalledWith('old', true);
      docker.findContainerByName.mockResolvedValue(null);
      engine.inspectContainer.mockReset();
    });

    it('keeps the old container and fails the deployment when -next never gets healthy', async () => {
      docker.findContainerByName.mockImplementation((n: string) =>
        Promise.resolve(n === 'aoox-app-web-abc123' ? { Id: 'old' } : null),
      );
      // The new container ('cid') fails; the old one keeps answering.
      engine.inspectContainer.mockImplementation((id: string) =>
        Promise.resolve(
          id === 'old'
            ? healthy('healthy')
            : healthy('unhealthy', 'connection refused'),
        ),
      );
      const a = {
        ...app(),
        hostPort: null,
        healthcheckPath: '/health',
      } as Application;
      const d = await runAndWait(deployment(), a);
      expect(d.status).toBe('failed');
      expect(d.errorMessage).toContain('connection refused');
      // The old version still serves: the app stays running (so the watchers
      // keep scanning it) and the log says so.
      expect(a.status).toBe('running');
      expect(dbRow.status).toBe('running');
      expect(d.logs).toContain('previous version is still serving');
      expect(engine.removeContainer).toHaveBeenCalledWith('cid', true);
      expect(engine.removeContainer).not.toHaveBeenCalledWith('old', true);
      expect(engine.stopContainer).not.toHaveBeenCalledWith('old', 10);
      expect(engine.renameContainer).not.toHaveBeenCalled();
      docker.findContainerByName.mockResolvedValue(null);
      engine.inspectContainer.mockReset();
    });

    it('marks the app errored when a plain replace leaves an unhealthy new container', async () => {
      // Host port: no blue/green, the old container was removed first and the
      // new one (same name) is up but failing its probe.
      docker.findContainerByName.mockResolvedValue({ Id: 'cid' });
      engine.inspectContainer.mockResolvedValue(
        healthy('unhealthy', 'connection refused'),
      );
      const a = { ...app(), healthcheckPath: '/health' } as Application;
      const d = await runAndWait(deployment(), a);
      expect(d.status).toBe('failed');
      expect(a.status).toBe('error');
      expect(dbRow.status).toBe('error');
      expect(d.logs).toContain('This was the first deployment');
      docker.findContainerByName.mockResolvedValue(null);
      engine.inspectContainer.mockReset();
    });

    describe('plain replace that fails its health check', () => {
      const PREV = 'localhost:5000/my-project/web-abc123:prev';
      const probeOutput =
        'wget: server returned error: HTTP/1.1 500 Internal Server Error';
      /** Old container exists on the first lookup; afterwards a container named like the app is the recovered one. */
      const setup = (recoverCreate: () => Promise<string>) => {
        let lookups = 0;
        docker.findContainerByName.mockImplementation(() => {
          lookups += 1;
          if (lookups === 1) return Promise.resolve({ Id: 'old' });
          // 2 = the recovery's own "existing" lookup (already removed).
          return Promise.resolve(lookups === 2 ? null : { Id: 'rec' });
        });
        let creates = 0;
        engine.createContainer.mockImplementation(() => {
          creates += 1;
          return creates === 1 ? Promise.resolve('cid') : recoverCreate();
        });
        engine.inspectContainer.mockImplementation((id: string) =>
          Promise.resolve(
            id === 'cid'
              ? healthy('unhealthy', probeOutput)
              : healthy('healthy'),
          ),
        );
      };
      const reset = () => {
        docker.findContainerByName.mockReset().mockResolvedValue(null);
        engine.createContainer.mockReset().mockResolvedValue('cid');
        engine.inspectContainer.mockReset();
      };
      const withPrev = () =>
        ({
          ...app(),
          healthcheckPath: '/health',
          currentImage: PREV,
        }) as Application;

      afterEach(reset);

      it('removes the broken container and recreates the previous image', async () => {
        setup(() => Promise.resolve('rec'));
        const a = withPrev();
        dbRow.currentImage = PREV;
        const d = await runAndWait(deployment(), a);
        expect(d.status).toBe('failed');
        expect(d.errorMessage).toContain('returned HTTP 500');
        expect(d.errorMessage).not.toContain('none of wget');
        expect(engine.removeContainer).toHaveBeenCalledWith('cid', true);
        const images = engine.createContainer.mock.calls.map(
          (c: unknown[]) => (c[0] as { Image: string }).Image,
        );
        expect(images[1]).toBe(PREV);
        expect(d.logs).toContain(
          `Rolled back to the previous image ${PREV}; the application keeps running.`,
        );
        expect(a.status).toBe('running');
        expect(dbRow).toMatchObject({ status: 'running', currentImage: PREV });
        expect(applications.repo.save).not.toHaveBeenCalled();
      });

      it('marks the app errored when the previous image cannot be restored', async () => {
        setup(() => Promise.reject(new Error('port is already allocated')));
        docker.findContainerByName.mockImplementation(() =>
          Promise.resolve(null),
        );
        docker.findContainerByName.mockResolvedValueOnce({ Id: 'old' });
        const a = withPrev();
        const d = await runAndWait(deployment(), a);
        expect(d.status).toBe('failed');
        expect(d.logs).toContain(
          `Could not restore the previous image ${PREV}: port is already allocated`,
        );
        expect(a.status).toBe('error');
        expect(dbRow.status).toBe('error');
        expect(d.logs).toContain('could not be restored');
        expect(d.logs).not.toContain(
          'the previous container was already replaced',
        );
        expect(d.logs).not.toContain('keeps running');
      });

      it('leaves nothing running on a first deployment (no currentImage)', async () => {
        setup(() => Promise.resolve('rec'));
        const a = {
          ...withPrev(),
          currentImage: null,
        } as unknown as Application;
        const d = await runAndWait(deployment(), a);
        expect(d.status).toBe('failed');
        expect(engine.removeContainer).toHaveBeenCalledWith('cid', true);
        expect(engine.createContainer).toHaveBeenCalledTimes(1);
        expect(d.logs).toContain('no previous image to roll back to');
        expect(d.logs).toContain(
          'This was the first deployment, so no previous version exists; nothing is running.',
        );
        expect(d.logs).not.toContain('No container is serving');
        docker.findContainerByName.mockResolvedValue(null);
        expect(a.status).toBe('error');
      });

      it('uses the first-deployment wording when there was no old container at all', async () => {
        docker.findContainerByName.mockResolvedValue(null);
        engine.inspectContainer.mockResolvedValue(
          healthy('unhealthy', probeOutput),
        );
        const a = {
          ...withPrev(),
          currentImage: null,
        } as unknown as Application;
        const d = await runAndWait(deployment(), a);
        expect(d.status).toBe('failed');
        expect(d.logs).toContain('This was the first deployment');
        expect(d.logs).not.toContain('previous container was already replaced');
        expect(a.status).toBe('error');
      });
    });

    describe('image without /bin/sh', () => {
      const noShell =
        'OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/sh": stat /bin/sh: no such file or directory';
      const failing = () => ({
        State: {
          Running: true,
          ExitCode: 0,
          Health: {
            Status: 'starting',
            Log: [{ ExitCode: -1, Output: noShell }],
          },
        },
      });
      afterEach(() => {
        engine.containerPathExists.mockReset().mockResolvedValue(true);
        engine.inspectContainer.mockReset();
        docker.findContainerByName.mockResolvedValue(null);
      });

      it('warns up front, then fails at once with the accurate message', async () => {
        engine.containerPathExists.mockResolvedValue(false);
        engine.inspectContainer.mockResolvedValue(failing());
        const a = { ...app(), healthcheckPath: '/health' } as Application;
        const d = await runAndWait(deployment(), a);
        expect(engine.containerPathExists).toHaveBeenCalledWith(
          'cid',
          '/bin/sh',
        );
        expect(d.logs).toContain('this image has no /bin/sh');
        expect(d.status).toBe('failed');
        expect(d.errorMessage).toContain('the image has no /bin/sh');
        expect(d.errorMessage).not.toContain('the probe failed');
        // Failed on the first probe entry, not after the 90 s retries.
        expect(engine.inspectContainer).toHaveBeenCalledTimes(1);
        expect(d.logs).toContain('This was the first deployment');
      });

      it('still reports the accurate message when the early check is unsure', async () => {
        engine.containerPathExists.mockResolvedValue(null);
        engine.inspectContainer.mockResolvedValue(failing());
        const a = { ...app(), healthcheckPath: '/health' } as Application;
        const d = await runAndWait(deployment(), a);
        expect(d.logs).not.toContain('this image has no /bin/sh');
        expect(d.errorMessage).toContain('the image has no /bin/sh');
      });

      it('writes no warning and fails nothing for an image that has a shell', async () => {
        engine.containerPathExists.mockResolvedValue(true);
        engine.inspectContainer.mockResolvedValue(healthy('healthy'));
        const a = { ...app(), healthcheckPath: '/health' } as Application;
        const d = await runAndWait(deployment(), a);
        expect(d.status).toBe('success');
        expect(d.logs).not.toContain('no /bin/sh');
      });

      it('does not check without a health check path', async () => {
        const a = { ...app(), healthcheckPath: null } as Application;
        await runAndWait(deployment(), a);
        expect(engine.containerPathExists).not.toHaveBeenCalled();
      });
    });

    it('keeps the app running when the failure happens before the old container is touched', async () => {
      // e.g. an env reference that no longer resolves: the old one still runs.
      docker.findContainerByName.mockResolvedValue({ Id: 'old' });
      engine.inspectContainer.mockResolvedValue({
        State: { Running: true, ExitCode: 0 },
      });
      envResolve.mockRejectedValueOnce(new Error('unknown reference'));
      const a = { ...app(), hostPort: null } as Application;
      const d = await runAndWait(deployment(), a);
      expect(d.status).toBe('failed');
      expect(a.status).toBe('running');
      expect(engine.removeContainer).not.toHaveBeenCalled();
      docker.findContainerByName.mockResolvedValue(null);
      engine.inspectContainer.mockReset();
    });

    it('falls back to a plain replace (but still gates on health) when a host port is published', async () => {
      docker.findContainerByName.mockResolvedValue({ Id: 'old' });
      engine.inspectContainer.mockResolvedValue(healthy('healthy'));
      const a = { ...app(), healthcheckPath: '/health' } as Application; // hostPort 8080
      const d = await runAndWait(deployment(), a);
      expect(d.status).toBe('success');
      const call = engine.createContainer.mock.calls.at(-1) as unknown[];
      expect(call[1]).toBe('aoox-app-web-abc123');
      expect(engine.renameContainer).not.toHaveBeenCalled();
      docker.findContainerByName.mockResolvedValue(null);
      engine.inspectContainer.mockReset();
    });
  });

  describe('external secret source', () => {
    const defaultResolve = envResolve.getMockImplementation()!;
    afterEach(() => envResolve.mockImplementation(defaultResolve));

    it('masks resolved secret values in the deployment log', async () => {
      envResolve.mockImplementation((a) =>
        Promise.resolve({
          env: parseEnvLines(a.env).map(([k, v]) => `${k}=${v}`),
          secrets: ['hunter2-top-secret'],
        }),
      );
      // The value is registered before the container is created, so an error
      // that echoes it (a daemon complaining about the env) is masked.
      engine.createContainer.mockRejectedValueOnce(
        new Error('invalid environment: API_KEY=hunter2-top-secret'),
      );
      const d = await runAndWait(deployment(), app());
      expect(d.status).toBe('failed');
      expect(d.logs).not.toContain('hunter2-top-secret');
      expect(d.errorMessage).not.toContain('hunter2-top-secret');
      expect(d.errorMessage).toContain('API_KEY=');
    });

    it('a failing source fails the deployment with its short message and leaves the old container alone', async () => {
      envResolve.mockRejectedValueOnce(
        new SecretSourceError(
          'Secret source "prod": login failed (HTTP 401: Invalid credentials)',
        ),
      );
      const d = await runAndWait(deployment(), app());
      expect(d.status).toBe('failed');
      expect(d.errorMessage).toContain('login failed (HTTP 401');
      expect(engine.removeContainer).not.toHaveBeenCalled();
      expect(engine.createContainer).not.toHaveBeenCalled();
    });

    it('deployments use the source; pull-request previews never do', async () => {
      await runAndWait(deployment(), app());
      expect(envResolve).toHaveBeenLastCalledWith(expect.anything(), {
        secretSource: true,
        plainContainer: false,
      });
      await runner.replaceContainer(
        app(),
        'localhost:5000/x/y:pr1',
        undefined,
        {
          name: 'aoox-app-web-abc123-pr1',
          routerName: 'web-abc123-pr1',
          domains: [],
          hostPort: null,
        },
      );
      expect(envResolve).toHaveBeenLastCalledWith(expect.anything(), {
        secretSource: false,
        plainContainer: true,
      });
    });
  });

  it('makes sure the proxy has the ACME resolver for an https host, never for custom-cert or http-only hosts, and never fails the deploy', async () => {
    ensureAcmeResolver.mockClear();
    applications.domains.find.mockResolvedValueOnce([
      { host: 'a.example.com', https: true, certificateId: null },
    ]);
    await runAndWait(deployment(), app());
    expect(ensureAcmeResolver).toHaveBeenCalledTimes(1);

    ensureAcmeResolver.mockClear();
    applications.domains.find.mockResolvedValueOnce([
      { host: 'a.example.com', https: true, certificateId: 'c1' },
      { host: 'b.example.com', https: false, certificateId: null },
    ]);
    await runAndWait(deployment(), app());
    expect(ensureAcmeResolver).not.toHaveBeenCalled();

    ensureAcmeResolver.mockRejectedValueOnce(new Error('pull failed'));
    applications.domains.find.mockResolvedValueOnce([
      { host: 'a.example.com', https: true, certificateId: null },
    ]);
    const d = deployment();
    await runAndWait(d, app());
    expect(d.status).toBe('success');
  });

  it('tells the proxy which domains serve an uploaded certificate (so they never ask ACME)', async () => {
    applications.domains.find.mockResolvedValueOnce([
      {
        host: 'a.example.com',
        https: true,
        certificateId: 'cert-1',
        middlewares: ['auth@file'],
      },
      { host: 'b.example.com', https: true, certificateId: null },
      { host: 'c.example.com', https: false, certificateId: null },
    ]);
    await runAndWait(deployment(), app());
    expect(labelsFor).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.any(Number),
      [
        {
          host: 'a.example.com',
          https: true,
          customCert: true,
          middlewares: ['auth@file'],
        },
        {
          host: 'b.example.com',
          https: true,
          customCert: false,
          middlewares: [],
        },
        {
          host: 'c.example.com',
          https: false,
          customCert: false,
          middlewares: [],
        },
      ],
      undefined, // the proxy double has no settings; the real service passes them
      { retry: true },
    );
  });

  describe('after a server move', () => {
    const OLD = { Id: 'old-c', Labels: { 'aoox.application': 'app1' } };
    const PREVIEW = { Id: 'old-pr', Labels: { 'aoox.application': 'app1' } };

    it('host to remote: the host containers (app, -next, previews) go after the deploy succeeds', async () => {
      dbRow.serverId = 'srv1';
      dbRow.previousDaemons = ['host'];
      engine.listContainers.mockResolvedValueOnce([OLD, PREVIEW]);
      const d = await runAndWait(deployment(), { ...app(), serverId: 'srv1' });
      expect(d.status).toBe('success');
      expect(engine.listContainers).toHaveBeenCalledWith({
        label: ['aoox.application=app1'],
      });
      expect(engine.removeContainer).toHaveBeenCalledWith('old-c', true);
      expect(engine.removeContainer).toHaveBeenCalledWith('old-pr', true);
      // the new daemon was never swept
      expect(remoteEngine.listContainers).not.toHaveBeenCalled();
      expect(dbRow.previousDaemons).toEqual([]);
    });

    it('remote to host: the server is swept', async () => {
      dbRow.previousDaemons = ['srv1'];
      remoteEngine.listContainers.mockResolvedValueOnce([OLD]);
      const d = await runAndWait(deployment(), app());
      expect(d.status).toBe('success');
      expect(remoteEngine.removeContainer).toHaveBeenCalledWith('old-c', true);
      expect(engine.listContainers).not.toHaveBeenCalled();
      expect(dbRow.previousDaemons).toEqual([]);
    });

    it('a failed deploy keeps the old containers serving and the list as it was', async () => {
      dbRow.serverId = 'srv1';
      dbRow.previousDaemons = ['host'];
      remoteEngine.createContainer.mockRejectedValueOnce(new Error('no space'));
      const d = await runAndWait(deployment(), { ...app(), serverId: 'srv1' });
      expect(d.status).toBe('failed');
      expect(engine.listContainers).not.toHaveBeenCalled();
      expect(engine.removeContainer).not.toHaveBeenCalled();
      expect(dbRow.previousDaemons).toEqual(['host']);
    });

    it('a sweep failure is only logged: the deploy succeeds and the daemon stays recorded', async () => {
      dbRow.serverId = 'srv1';
      dbRow.previousDaemons = ['host'];
      engine.listContainers.mockRejectedValueOnce(new Error('daemon down'));
      const d = await runAndWait(deployment(), { ...app(), serverId: 'srv1' });
      expect(d.status).toBe('success');
      expect(dbRow.previousDaemons).toEqual(['host']);
    });

    it('a deleted server row (not found) is dropped from the list', async () => {
      dbRow.previousDaemons = ['gone'];
      const remote = runner['remote'] as { forServer: unknown };
      const original = remote.forServer;
      remote.forServer = (id: string | null) =>
        id === 'gone'
          ? Promise.reject(new NotFoundException('Server not found'))
          : (original as (i: string | null) => Promise<unknown>)(id);
      const d = await runAndWait(deployment(), app());
      remote.forServer = original;
      expect(d.status).toBe('success');
      expect(dbRow.previousDaemons).toEqual([]);
    });

    it('moved again while the deploy ran: nothing is swept by the stale copy', async () => {
      dbRow.serverId = 'srv2';
      dbRow.previousDaemons = ['host'];
      const d = await runAndWait(deployment(), { ...app(), serverId: 'srv1' });
      expect(d.status).toBe('success');
      expect(engine.listContainers).not.toHaveBeenCalled();
      expect(dbRow.previousDaemons).toEqual(['host']);
    });

    it('retiring a daemon re-syncs its certificate files, only when a domain uses one', async () => {
      dbRow.serverId = 'srv1';
      dbRow.previousDaemons = ['host'];
      let d = await runAndWait(deployment(), { ...app(), serverId: 'srv1' });
      expect(d.status).toBe('success');
      expect(certSync.syncServer).not.toHaveBeenCalled();

      applications.domains.count.mockResolvedValueOnce(1);
      dbRow.previousDaemons = ['host'];
      d = await runAndWait(deployment(), { ...app(), serverId: 'srv1' });
      expect(d.status).toBe('success');
      expect(certSync.syncServer).toHaveBeenCalledTimes(1);
      expect(certSync.syncServer).toHaveBeenCalledWith(null);
    });

    it('a failed certificate sync after retiring never fails the deploy', async () => {
      applications.domains.count.mockResolvedValueOnce(1);
      certSync.syncServer.mockRejectedValueOnce(new Error('proxy down'));
      dbRow.previousDaemons = ['srv1'];
      const d = await runAndWait(deployment(), app());
      expect(d.status).toBe('success');
      expect(certSync.syncServer).toHaveBeenCalledWith('srv1');
      expect(dbRow.previousDaemons).toEqual([]);
    });

    it('config applies sweep too; no move means no daemon calls at all', async () => {
      const plain = { ...app(), currentImage: 'img:1' } as Application;
      await runner.applyRuntimeConfig(plain);
      expect(engine.listContainers).not.toHaveBeenCalled();
      expect(remoteEngine.listContainers).not.toHaveBeenCalled();

      dbRow.previousDaemons = ['srv1'];
      remoteEngine.listContainers.mockResolvedValueOnce([OLD]);
      await runner.applyRuntimeConfig(plain);
      expect(remoteEngine.removeContainer).toHaveBeenCalledWith('old-c', true);
    });
  });

  it('rolls back by re-running an earlier image without building or pushing', async () => {
    const a = app();
    const d = {
      id: 'rb1',
      kind: 'rollback',
      status: 'queued',
      imageRef: 'localhost:5000/my-project/web-abc123:oldtag',
      logs: '',
    } as Deployment;
    await runAndWait(d, a);
    expect(d.status).toBe('success');
    expect(engine.buildFromGit).not.toHaveBeenCalled();
    expect(engine.pushImage).not.toHaveBeenCalled();
    expect(docker.ensureImage).toHaveBeenCalledWith(d.imageRef);
    expect(engine.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({ Image: d.imageRef }),
      'aoox-app-web-abc123',
    );
    expect(a.currentImage).toBe(d.imageRef);
  });

  it('uses an authenticated clone URL for private repos and never logs the token', async () => {
    engine.buildFromGit.mockRejectedValueOnce(
      new Error(
        'fatal: could not clone https://u:SECRET-TOKEN@example.com/repo.git',
      ),
    );
    const a = { ...app(), gitCredentialId: 'cred1' } as Application;
    const d = await runAndWait(deployment(), a);
    const [opts] = engine.buildFromGit.mock.calls[0] as [{ remote: string }];
    expect(opts.remote).toBe(
      'https://u:SECRET-TOKEN@example.com/repo.git#main',
    );
    expect(d.status).toBe('failed');
    expect(d.logs).not.toContain('SECRET-TOKEN');
    expect(d.logs).toContain('***');
    expect(d.errorMessage).not.toContain('SECRET-TOKEN');
    expect(d.logs).toContain('(authenticated)');
  });

  it('masks build arg values in the build output and error', async () => {
    engine.buildFromGit.mockRejectedValueOnce(
      new Error(
        'RUN echo $API_URL failed: https://api.internal/x?k=bld-arg-value',
      ),
    );
    const a = {
      ...app(),
      buildArgs: 'API_URL=https://api.internal\nTOKEN_X=bld-arg-value\nN=42',
    };
    const d = await runAndWait(deployment(), a);
    expect(d.status).toBe('failed');
    expect(d.logs).not.toContain('bld-arg-value');
    expect(d.logs).not.toContain('https://api.internal');
    expect(d.errorMessage).not.toContain('bld-arg-value');
    expect(d.errorMessage).toContain('RUN echo $API_URL failed');
  });

  it('deploys to a remote server on its own daemon, without a registry push, routed by the server proxy', async () => {
    registries.findSelfHosted.mockResolvedValueOnce(null); // no registry needed remotely
    const d = await runAndWait(deployment(), {
      ...app(),
      serverId: 'srv1',
    });
    expect(d.status).toBe('success');
    expect(d.imageRef).toBe('aoox/my-project/web-abc123:deadbeefcafe');
    expect(remoteEngine.buildFromGit).toHaveBeenCalled();
    expect(remoteEngine.pushImage).not.toHaveBeenCalled();
    expect(engine.buildFromGit).not.toHaveBeenCalled();
    expect(remoteEngine.createContainer).toHaveBeenCalled();
    expect(d.logs).toContain('Image kept on the server');
    expect(d.logs).toContain('on ssh://deploy@vps:22');
    // Domains are looked up and labelled with the server's own proxy settings.
    expect(applications.domains.find).toHaveBeenCalled();
    expect(servers.findOrFail).toHaveBeenCalledWith('srv1');
  });
});

describe('failureNote', () => {
  it('matches the case', () => {
    expect(failureNote('running', false, false)).toContain('still serving');
    expect(failureNote('error', true, false)).toContain(
      'This was the first deployment, so no previous version exists; nothing is running.',
    );
    expect(failureNote('error', false, true)).toContain(
      'could not be restored',
    );
    expect(failureNote('error', false, false)).toContain(
      'the previous container was already replaced',
    );
    // First deployment wins over a recovery flag; a running app never gets the error text.
    expect(failureNote('error', true, true)).toContain('first deployment');
    expect(failureNote('running', true, true)).toContain('still serving');
  });
});
