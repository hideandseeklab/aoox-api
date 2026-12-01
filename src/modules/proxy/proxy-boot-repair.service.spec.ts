import { Logger } from '@nestjs/common';
import {
  BOOT_REPAIR_DELAY_MS,
  ProxyBootRepairService,
} from './proxy-boot-repair.service';

function make(ensure: jest.Mock) {
  const local = { httpPort: 80, httpsPort: 443, acmeEmail: 'a@b.test' };
  const proxy = { ensureAcmeResolver: ensure, localSettings: local };
  const docker = { engine: { target: 'host' } };
  const svc = new ProxyBootRepairService(proxy as never, docker as never);
  return { svc, local, docker };
}

describe('ProxyBootRepairService', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = env;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('calls the helper once with the local docker and settings after the delay', async () => {
    process.env.NODE_ENV = 'production';
    jest.useFakeTimers();
    const ensure = jest.fn().mockResolvedValue(false);
    const { svc, local, docker } = make(ensure);
    svc.onApplicationBootstrap();
    expect(ensure).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(BOOT_REPAIR_DELAY_MS);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure).toHaveBeenCalledWith(docker, local);
    await jest.advanceTimersByTimeAsync(BOOT_REPAIR_DELAY_MS * 3);
    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('does nothing under NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    jest.useFakeTimers();
    const ensure = jest.fn();
    make(ensure).svc.onApplicationBootstrap();
    await jest.advanceTimersByTimeAsync(BOOT_REPAIR_DELAY_MS * 2);
    expect(ensure).not.toHaveBeenCalled();
  });

  it('swallows errors and logs one warning', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const { svc } = make(jest.fn().mockRejectedValue(new Error('no daemon')));
    await expect(svc.repair()).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('no daemon');
  });

  it('warns when it recreated and stays quiet otherwise', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    await make(jest.fn().mockResolvedValue(false)).svc.repair();
    expect(warn).not.toHaveBeenCalled();
    await expect(
      make(jest.fn().mockResolvedValue(true)).svc.repair(),
    ).resolves.toBe(true);
    expect(String(warn.mock.calls[0][0])).toContain('recreated it');
  });
});
