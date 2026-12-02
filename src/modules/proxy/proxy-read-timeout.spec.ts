import { ProxyService, ProxySettings } from './proxy.service';

const settings: ProxySettings = {
  httpPort: 80,
  httpsPort: 443,
  acmeEmail: null,
  acmeStaging: false,
};
const WEB = '--entrypoints.web.transport.respondingtimeouts.readtimeout=300s';
const SECURE =
  '--entrypoints.websecure.transport.respondingtimeouts.readtimeout=300s';

function make(env: Record<string, string>, existingCmd?: string[]) {
  const created: { Cmd: string[] }[] = [];
  const engine = {
    createVolume: jest.fn().mockResolvedValue(undefined),
    systemInfo: jest.fn().mockResolvedValue({}),
    removeContainer: jest.fn().mockResolvedValue(undefined),
    createContainer: jest.fn((body: { Cmd: string[] }) => {
      created.push(body);
      return Promise.resolve('new');
    }),
    startContainer: jest.fn().mockResolvedValue(undefined),
    connectNetwork: jest.fn(),
    inspectContainer: jest.fn().mockResolvedValue(
      existingCmd
        ? {
            Config: { Cmd: existingCmd },
            HostConfig: { Binds: [] },
          }
        : null,
    ),
    target: 'local',
  };
  const docker = {
    engine,
    hostDockerSocket: '/var/run/docker.sock',
    ensureImage: jest.fn().mockResolvedValue(undefined),
    ensureNetwork: jest.fn().mockResolvedValue(undefined),
    findContainerByName: jest
      .fn()
      .mockResolvedValue(existingCmd ? { Id: 'old', State: 'running' } : null),
  };
  const proxy = new ProxyService(
    { logConfig: undefined } as never,
    { get: (k: string) => env[k] } as never,
    { credentialsFor: jest.fn().mockResolvedValue(null) } as never,
  );
  return { proxy, docker, created };
}

describe('PROXY_READ_TIMEOUT on the proxy container', () => {
  it('passes the flag for both entrypoints (seconds and duration forms)', async () => {
    for (const raw of ['300', '300s', '5m']) {
      const { proxy, docker, created } = make({ PROXY_READ_TIMEOUT: raw });
      await proxy.provisionOn(docker as never, settings);
      expect(created[0].Cmd).toEqual(expect.arrayContaining([WEB, SECURE]));
    }
  });

  it('passes nothing when unset, empty or invalid, and warns once without throwing', async () => {
    for (const raw of [undefined, '', '  ', 'abc', '0', '90000']) {
      const env: Record<string, string> = {};
      if (raw !== undefined) env.PROXY_READ_TIMEOUT = raw;
      const { proxy, docker, created } = make(env);
      const warn = jest
        .spyOn(
          (proxy as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation();
      await proxy.provisionOn(docker as never, settings);
      await proxy.provisionOn(docker as never, settings);
      expect(created[0].Cmd.some((c) => c.includes('readtimeout'))).toBe(false);
      expect(created[1].Cmd.some((c) => c.includes('readtimeout'))).toBe(false);
      expect(warn).toHaveBeenCalledTimes(
        ['abc', '0', '90000'].includes(raw ?? '') ? 1 : 0,
      );
    }
  });

  it('is kept by the settingsOf-based recreates (certs upgrade, ACME)', async () => {
    const a = make({ PROXY_READ_TIMEOUT: '300' }, ['--providers.docker=true']);
    await expect(
      a.proxy.upgradeToCustomCerts(a.docker as never, settings),
    ).resolves.toBe(true);
    expect(a.created[0].Cmd).toEqual(expect.arrayContaining([WEB, SECURE]));

    const b = make({ PROXY_READ_TIMEOUT: '300' }, ['--providers.docker=true']);
    await expect(
      b.proxy.recreateWithAcme(b.docker as never, 'ops@example.com', settings),
    ).resolves.toBe(true);
    expect(b.created[0].Cmd).toEqual(expect.arrayContaining([WEB, SECURE]));
  });

  it('reports the running value and the configured one in the status', async () => {
    const running = make({ PROXY_READ_TIMEOUT: '600' }, [WEB, SECURE]);
    const s1 = await running.proxy.statusOn(running.docker as never, settings);
    expect(s1.readTimeout).toBe(300);
    expect(s1.configuredReadTimeout).toBe(600);

    const old = make({}, ['--providers.docker=true']);
    const s2 = await old.proxy.statusOn(old.docker as never, settings);
    expect(s2.readTimeout).toBeNull();
    expect(s2.configuredReadTimeout).toBeNull();

    const none = make({ PROXY_READ_TIMEOUT: '300' });
    const s3 = await none.proxy.statusOn(none.docker as never, settings);
    expect(s3).toMatchObject({
      installed: false,
      readTimeout: null,
      configuredReadTimeout: 300,
    });
  });

  describe('stored value (database)', () => {
    const W600 =
      '--entrypoints.web.transport.respondingtimeouts.readtimeout=600s';
    const S600 =
      '--entrypoints.websecure.transport.respondingtimeouts.readtimeout=600s';

    it('precedence: stored value, then env, then Traefik default', () => {
      const { proxy } = make({ PROXY_READ_TIMEOUT: '300' });
      expect(proxy.effectiveReadTimeout({ readTimeout: 600 })).toEqual({
        seconds: 600,
        source: 'db',
      });
      expect(proxy.effectiveReadTimeout({ readTimeout: null })).toEqual({
        seconds: 300,
        source: 'env',
      });
      expect(proxy.effectiveReadTimeout({})).toEqual({
        seconds: 300,
        source: 'env',
      });
      const bare = make({}).proxy;
      expect(bare.effectiveReadTimeout({ readTimeout: null })).toEqual({
        seconds: null,
        source: 'default',
      });
    });

    it('the host value is part of localSettings', () => {
      const { proxy } = make({});
      expect(proxy.localSettings.readTimeout).toBeNull();
      proxy.hostReadTimeout = 900;
      expect(proxy.localSettings.readTimeout).toBe(900);
    });

    it('provisioning uses the stored value over the env one', async () => {
      const { proxy, docker, created } = make({ PROXY_READ_TIMEOUT: '300' });
      await proxy.provisionOn(docker as never, {
        ...settings,
        readTimeout: 600,
      });
      expect(created[0].Cmd).toEqual(expect.arrayContaining([W600, S600]));
      expect(created[0].Cmd).not.toContain(WEB);
    });

    it('settingsOf keeps the stored value, never the running container one', () => {
      const inspect = { Config: { Cmd: [WEB, SECURE] } };
      expect(
        ProxyService.settingsOf(inspect, { ...settings, readTimeout: 600 })
          .readTimeout,
      ).toBe(600);
      expect(
        ProxyService.settingsOf(inspect, { ...settings, readTimeout: null })
          .readTimeout,
      ).toBeNull();
    });

    it('every recreate keeps the stored value (certs upgrade, ACME, read timeout)', async () => {
      const stored = { ...settings, readTimeout: 600 };
      const cases: Array<(p: ReturnType<typeof make>) => Promise<boolean>> = [
        (p) => p.proxy.upgradeToCustomCerts(p.docker as never, stored),
        (p) =>
          p.proxy.recreateWithAcme(
            p.docker as never,
            'ops@example.com',
            stored,
          ),
        (p) => p.proxy.recreateWithReadTimeout(p.docker as never, stored),
      ];
      for (const run of cases) {
        // The running container still has the OLD 300 s flags.
        const m = make({}, ['--providers.docker=true', WEB, SECURE]);
        await expect(run(m)).resolves.toBe(true);
        expect(m.created[0].Cmd).toEqual(expect.arrayContaining([W600, S600]));
        expect(m.created[0].Cmd).not.toContain(WEB);
      }
    });

    it('recreateWithReadTimeout keeps the ACME email of the running container and skips a missing proxy', async () => {
      const m = make({}, [
        '--certificatesresolvers.le.acme.email=a@b.test',
        WEB,
        SECURE,
      ]);
      await m.proxy.recreateWithReadTimeout(m.docker as never, {
        ...settings,
        readTimeout: null,
      });
      expect(m.created[0].Cmd).toContain(
        '--certificatesresolvers.le.acme.email=a@b.test',
      );
      expect(m.created[0].Cmd.some((c) => c.includes('readtimeout'))).toBe(
        false,
      );

      const none = make({});
      await expect(
        none.proxy.recreateWithReadTimeout(none.docker as never, settings),
      ).resolves.toBe(false);
      expect(none.created).toHaveLength(0);
    });

    it('status reports the effective value and its source', async () => {
      const m = make({ PROXY_READ_TIMEOUT: '300' }, [WEB, SECURE]);
      const fromDb = await m.proxy.statusOn(m.docker as never, {
        ...settings,
        readTimeout: 600,
      });
      expect(fromDb).toMatchObject({
        readTimeout: 300,
        configuredReadTimeout: 600,
        readTimeoutSource: 'db',
      });
      const fromEnv = await m.proxy.statusOn(m.docker as never, settings);
      expect(fromEnv.readTimeoutSource).toBe('env');
      const none = make({});
      expect(
        (await none.proxy.statusOn(none.docker as never, settings))
          .readTimeoutSource,
      ).toBe('default');
    });
    it('a hand-built host settings object without readTimeout still gets the stored host value', async () => {
      const { proxy, docker, created } = make({});
      proxy.hostReadTimeout = 600;
      await proxy.provisionOn(docker as never, settings);
      expect(created[0].Cmd).toEqual(expect.arrayContaining([W600, S600]));
      // ...but a server proxy (serverId set) does not inherit the host value.
      await proxy.provisionOn(docker as never, { ...settings, serverId: 's1' });
      expect(created[1].Cmd.some((c) => c.includes('readtimeout'))).toBe(false);
      // ...and an explicit null clears it.
      await proxy.provisionOn(docker as never, {
        ...settings,
        readTimeout: null,
      });
      expect(created[2].Cmd.some((c) => c.includes('readtimeout'))).toBe(false);
    });

    it('DNS-01 and swarm provisioning keep the stored value next to their own flags', async () => {
      const { proxy, docker, created } = make({});
      docker.engine.systemInfo.mockResolvedValue({
        Swarm: { LocalNodeState: 'active', ControlAvailable: true },
      });
      (
        proxy as unknown as { dnsBindings: { credentialsFor: jest.Mock } }
      ).dnsBindings.credentialsFor = jest
        .fn()
        .mockResolvedValue({ token: 'tok' });
      await proxy.provisionOn(docker as never, {
        ...settings,
        acmeEmail: 'ops@example.com',
        readTimeout: 600,
      });
      const cmd = created[0].Cmd;
      expect(cmd).toEqual(expect.arrayContaining([W600, S600]));
      expect(cmd).toContain('--providers.swarm=true');
      expect(cmd.some((c) => c.includes('certificatesresolvers.le-dns'))).toBe(
        true,
      );
    });
  });
});
