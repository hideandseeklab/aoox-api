import { BadGatewayException, ConflictException } from '@nestjs/common';
import { ProxyService } from '../proxy/proxy.service';
import { ProxyReadTimeoutService } from './proxy-read-timeout.service';

const FLAG = (ep: string, s: number) =>
  `--entrypoints.${ep}.transport.respondingtimeouts.readtimeout=${s}s`;

/** A fake daemon whose proxy (if any) is described by `running`. */
function make(opts: {
  running?: number | null | 'absent' | 'stopped';
  env?: string;
  stored?: number | null;
  recreateFails?: boolean;
}) {
  const env: Record<string, string> = {};
  if (opts.env) env.PROXY_READ_TIMEOUT = opts.env;
  const proxy = new ProxyService(
    {} as never,
    { get: (k: string) => env[k] } as never,
    { credentialsFor: jest.fn() } as never,
  );
  proxy.hostReadTimeout = opts.stored ?? null;

  const state = {
    present: opts.running !== 'absent' && opts.running !== undefined,
    up: opts.running !== 'stopped',
    seconds: typeof opts.running === 'number' ? opts.running : null,
  };
  const docker = {
    engine: {
      target: 'x',
      inspectContainer: jest.fn(() =>
        Promise.resolve({
          Config: {
            Cmd:
              state.seconds === null
                ? []
                : [
                    FLAG('web', state.seconds),
                    FLAG('websecure', state.seconds),
                  ],
          },
          HostConfig: {},
        }),
      ),
    },
    findContainerByName: jest.fn(() =>
      Promise.resolve(
        state.present
          ? { Id: 'p', State: state.up ? 'running' : 'exited' }
          : null,
      ),
    ),
  };
  const recreate = jest
    .spyOn(proxy, 'recreateWithReadTimeout')
    .mockImplementation((_d, s) => {
      if (opts.recreateFails) return Promise.reject(new Error('boom'));
      state.seconds = proxy.effectiveReadTimeout(s).seconds;
      return Promise.resolve(true);
    });

  const row = {
    id: 'srv-1',
    proxyHttpPort: 80,
    proxyHttpsPort: 443,
    acmeEmail: null,
    acmeStaging: false,
    proxyReadTimeoutSeconds: opts.stored ?? null,
  };
  const servers = {
    findOrFail: jest.fn(() => Promise.resolve({ ...row })),
    repo: {
      update: jest.fn(
        (_id: string, patch: { proxyReadTimeoutSeconds: number | null }) => {
          row.proxyReadTimeoutSeconds = patch.proxyReadTimeoutSeconds;
          return Promise.resolve();
        },
      ),
    },
  };
  const hostSettings = {
    setReadTimeout: jest.fn((s: number | null) => {
      proxy.hostReadTimeout = s;
      return Promise.resolve();
    }),
  };
  const remote = { forServer: jest.fn(() => Promise.resolve(docker)) };
  const service = new ProxyReadTimeoutService(
    proxy,
    hostSettings as never,
    remote as never,
    servers as never,
  );
  return { service, proxy, recreate, servers, hostSettings, row, remote };
}

describe('ProxyReadTimeoutService', () => {
  it('a running proxy needs confirmation: 409 proxy-restart-required, nothing saved', async () => {
    const m = make({ running: null });
    const err = await m.service.set(null, 600, false).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: 'proxy-restart-required',
    });
    expect(m.hostSettings.setReadTimeout).not.toHaveBeenCalled();
    expect(m.recreate).not.toHaveBeenCalled();
  });

  it('with acceptance it saves and recreates the host proxy', async () => {
    const m = make({ running: null });
    const result = await m.service.set(null, 600, true);
    expect(m.hostSettings.setReadTimeout).toHaveBeenCalledWith(600);
    expect(m.recreate).toHaveBeenCalledTimes(1);
    expect(m.recreate.mock.calls[0][1].readTimeout).toBe(600);
    expect(result).toMatchObject({
      stored: 600,
      configured: 600,
      source: 'db',
      running: 600,
      needsRecreate: false,
    });
  });

  it('a server proxy is saved on its row and recreated with the server settings', async () => {
    const m = make({ running: null });
    await m.service.set('srv-1', 1800, true);
    expect(m.servers.repo.update).toHaveBeenCalledWith('srv-1', {
      proxyReadTimeoutSeconds: 1800,
    });
    expect(m.hostSettings.setReadTimeout).not.toHaveBeenCalled();
    expect(m.recreate.mock.calls[0][1]).toMatchObject({
      serverId: 'srv-1',
      readTimeout: 1800,
    });
  });

  it('a stopped or missing proxy only saves (no 409, no recreate)', async () => {
    for (const running of ['stopped', 'absent'] as const) {
      const m = make({ running });
      const result = await m.service.set(null, 600, false);
      expect(m.hostSettings.setReadTimeout).toHaveBeenCalledWith(600);
      expect(m.recreate).not.toHaveBeenCalled();
      expect(result.stored).toBe(600);
    }
  });

  it('does not recreate when the running proxy already has the value', async () => {
    const m = make({ running: 600 });
    await m.service.set(null, 600, false);
    expect(m.recreate).not.toHaveBeenCalled();
    expect(m.hostSettings.setReadTimeout).toHaveBeenCalledWith(600);
  });

  it('clearing falls back to the env value and recreates when that differs', async () => {
    const m = make({ running: 600, stored: 600, env: '300' });
    await m.service.set(null, null, true);
    expect(m.hostSettings.setReadTimeout).toHaveBeenCalledWith(null);
    expect(m.recreate.mock.calls[0][1].readTimeout).toBeNull();
    const result = await m.service.state(null);
    expect(result).toMatchObject({
      configured: 300,
      source: 'env',
      running: 300,
    });
  });

  it('saving the stored value again repairs a running proxy that drifted', async () => {
    const m = make({ running: 60, stored: 600 });
    await expect(m.service.state(null)).resolves.toMatchObject({
      needsRecreate: true,
    });
    await expect(m.service.set(null, 600, false)).rejects.toBeInstanceOf(
      ConflictException,
    );
    await m.service.set(null, 600, true);
    expect(m.recreate).toHaveBeenCalledTimes(1);
  });

  it('a failed recreate restores the previous value and answers 502', async () => {
    const host = make({ running: null, stored: 120, recreateFails: true });
    await expect(host.service.set(null, 600, true)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(host.proxy.hostReadTimeout).toBe(120);
    expect(host.hostSettings.setReadTimeout.mock.calls).toEqual([[600], [120]]);

    const srv = make({ running: null, stored: null, recreateFails: true });
    await expect(srv.service.set('srv-1', 600, true)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(srv.row.proxyReadTimeoutSeconds).toBeNull();
  });

  it('an unreachable daemon answers 502 and saves nothing', async () => {
    const m = make({ running: null });
    m.remote.forServer.mockRejectedValue(new Error('down'));
    await expect(m.service.set(null, 600, true)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(m.hostSettings.setReadTimeout).not.toHaveBeenCalled();
  });
});
