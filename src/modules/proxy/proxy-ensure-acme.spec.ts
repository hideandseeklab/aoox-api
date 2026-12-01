import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { SetRegistryDomainService } from '../registry/set-registry-domain/set-registry-domain.service';
import { ProxyService } from './proxy.service';

const ACME = (email: string) =>
  `--certificatesresolvers.le.acme.email=${email}`;

function settings(acmeEmail: string | null) {
  return {
    httpPort: 80,
    httpsPort: 443,
    acmeEmail,
    acmeStaging: false,
    serverId: null,
  };
}

function build(cmd: string[] | null, state = 'running') {
  const docker = {
    engine: {
      target: 'local',
      inspectContainer: jest.fn().mockResolvedValue({
        Config: { Cmd: cmd ?? [] },
        HostConfig: { PortBindings: { '443/tcp': [{ HostPort: '8443' }] } },
      }),
    },
    findContainerByName: jest
      .fn()
      .mockResolvedValue(cmd === null ? null : { Id: 'p1', State: state }),
  };
  const proxy = new ProxyService(
    {} as never,
    { get: jest.fn() } as never,
    { credentialsFor: jest.fn() } as never,
  );
  const provisionOn = jest
    .spyOn(proxy, 'provisionOn')
    .mockResolvedValue(undefined);
  return { proxy, docker, provisionOn };
}

describe('ProxyService.ensureAcmeResolver', () => {
  it('recreates a running proxy that has no le resolver, keeping its ports', async () => {
    const { proxy, docker, provisionOn } = build([]);
    await expect(
      proxy.ensureAcmeResolver(docker as never, settings('me@example.com')),
    ).resolves.toBe(true);
    expect(provisionOn).toHaveBeenCalledWith(
      docker,
      expect.objectContaining({ acmeEmail: 'me@example.com', httpsPort: 8443 }),
    );
  });

  it('recreates when the running proxy has another email', async () => {
    const { proxy, docker, provisionOn } = build([ACME('old@example.com')]);
    await expect(
      proxy.ensureAcmeResolver(docker as never, settings('new@example.com')),
    ).resolves.toBe(true);
    expect(provisionOn).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when it matches, has no email, or is stopped/missing', async () => {
    const same = build([ACME('me@example.com')]);
    await expect(
      same.proxy.ensureAcmeResolver(
        same.docker as never,
        settings('me@example.com'),
      ),
    ).resolves.toBe(false);
    expect(same.provisionOn).not.toHaveBeenCalled();

    // never downgrades a working resolver, never even looks at the daemon
    const noEmail = build([ACME('me@example.com')]);
    await expect(
      noEmail.proxy.ensureAcmeResolver(noEmail.docker as never, settings(null)),
    ).resolves.toBe(false);
    expect(noEmail.docker.findContainerByName).not.toHaveBeenCalled();

    const stopped = build([], 'exited');
    await expect(
      stopped.proxy.ensureAcmeResolver(
        stopped.docker as never,
        settings('me@example.com'),
      ),
    ).resolves.toBe(false);
    const missing = build(null);
    await expect(
      missing.proxy.ensureAcmeResolver(
        missing.docker as never,
        settings('me@example.com'),
      ),
    ).resolves.toBe(false);
    expect(stopped.provisionOn).not.toHaveBeenCalled();
    expect(missing.provisionOn).not.toHaveBeenCalled();
  });

  it('serialises concurrent callers: the second sees a matching proxy', async () => {
    const { proxy, docker } = build([]);
    let cmd: string[] = [];
    docker.engine.inspectContainer.mockImplementation(() =>
      Promise.resolve({ Config: { Cmd: cmd }, HostConfig: {} }),
    );
    const provisionOn = jest
      .spyOn(proxy, 'provisionOn')
      .mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 10));
        cmd = [ACME('me@example.com')];
      });
    const s = settings('me@example.com');
    const [a, b] = await Promise.all([
      proxy.ensureAcmeResolver(docker as never, s),
      proxy.ensureAcmeResolver(docker as never, s),
    ]);
    expect([a, b]).toEqual([true, false]);
    expect(provisionOn).toHaveBeenCalledTimes(1);
  });

  it('a failed recreate rejects but does not block the next call', async () => {
    const { proxy, docker, provisionOn } = build([]);
    provisionOn.mockRejectedValueOnce(new Error('pull failed'));
    const s = settings('me@example.com');
    await expect(proxy.ensureAcmeResolver(docker as never, s)).rejects.toThrow(
      'pull failed',
    );
    await expect(proxy.ensureAcmeResolver(docker as never, s)).resolves.toBe(
      true,
    );
  });

  it('statusOn reports the email the running container really has', async () => {
    const { proxy, docker } = build([ACME('run@example.com')]);
    const status = await proxy.statusOn(
      docker as never,
      settings('env@example.com'),
    );
    expect(status.acmeEmail).toBe('env@example.com');
    expect(status.acmeResolverEmail).toBe('run@example.com');
    const bare = build([]);
    expect(
      (await bare.proxy.statusOn(bare.docker as never, settings('x@y.z')))
        .acmeResolverEmail,
    ).toBeNull();
  });
});

describe('SetRegistryDomainService', () => {
  function make(opts: {
    email: string | null;
    running?: boolean;
    ensure?: jest.Mock;
  }) {
    const registry = {
      id: 'r1',
      type: 'self-hosted',
      storageDestinationId: null,
      domain: null,
      url: 'localhost:5000',
    };
    const registries = {
      findOrFail: jest.fn().mockResolvedValue(registry),
      toDto: jest.fn((r: unknown) => ({ ...(r as object) })),
      repo: { save: jest.fn().mockResolvedValue(undefined) },
    };
    const selfHosted = {
      setDomain: jest.fn().mockResolvedValue(undefined),
      publicUrl: 'localhost:5000',
    };
    const local = settings(opts.email);
    const proxy = {
      status: jest.fn().mockResolvedValue({
        installed: true,
        running: opts.running ?? true,
        acmeEmail: opts.email,
        httpsPort: 443,
      }),
      localSettings: local,
      ensureAcmeResolver: opts.ensure ?? jest.fn().mockResolvedValue(false),
    };
    const docker = { engine: {} };
    // buildLabels is a static on the real class
    const service = new SetRegistryDomainService(
      registries as never,
      selfHosted as never,
      proxy as never,
      { resolve: jest.fn() } as never,
      docker as never,
    );
    return { service, selfHosted, proxy, docker, local, registries };
  }

  it('recreates the proxy before recreating the registry and reports it', async () => {
    const order: string[] = [];
    const ensure = jest.fn(() => {
      order.push('ensure');
      return Promise.resolve(true);
    });
    const m = make({ email: 'me@example.com', ensure });
    m.selfHosted.setDomain.mockImplementation(() => {
      order.push('setDomain');
      return Promise.resolve();
    });
    const res = await m.service.execute('r1', {
      domain: 'Registry.Example.com',
    });
    expect(ensure).toHaveBeenCalledWith(m.docker, m.local);
    expect(order).toEqual(['ensure', 'setDomain']);
    expect(res.proxyRecreated).toBe(true);
    expect(res.domain).toBe('registry.example.com');
    const [labels] = m.selfHosted.setDomain.mock.calls[0] as [
      Record<string, string>,
    ];
    expect(Object.values(labels)).toContain('le');
  });

  it('reports proxyRecreated false when the proxy already matched', async () => {
    const m = make({ email: 'me@example.com' });
    const res = await m.service.execute('r1', { domain: 'r.example.com' });
    expect(res.proxyRecreated).toBe(false);
  });

  it('refuses without an ACME email, naming the fix, and touches nothing', async () => {
    const m = make({ email: null });
    await expect(
      m.service.execute('r1', { domain: 'r.example.com' }),
    ).rejects.toThrow(/Let's Encrypt email is required.*ACME/);
    expect(m.proxy.ensureAcmeResolver).not.toHaveBeenCalled();
    expect(m.selfHosted.setDomain).not.toHaveBeenCalled();
  });

  it('still refuses a missing/stopped proxy', async () => {
    const m = make({ email: 'me@example.com', running: false });
    await expect(
      m.service.execute('r1', { domain: 'r.example.com' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers 502 and leaves the registry alone when the proxy recreate fails', async () => {
    const m = make({
      email: 'me@example.com',
      ensure: jest.fn().mockRejectedValue(new Error('pull failed')),
    });
    await expect(
      m.service.execute('r1', { domain: 'r.example.com' }),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(m.selfHosted.setDomain).not.toHaveBeenCalled();
  });

  it('removing the domain does not touch the proxy', async () => {
    const m = make({ email: null });
    const res = await m.service.execute('r1', { domain: null });
    expect(m.proxy.ensureAcmeResolver).not.toHaveBeenCalled();
    expect(res.proxyRecreated).toBe(false);
  });
});
