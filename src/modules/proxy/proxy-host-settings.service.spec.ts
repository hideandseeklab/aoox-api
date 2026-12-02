import { ProxyHostSettingsService } from './proxy-host-settings.service';

function make(row: { readTimeoutSeconds: number | null } | null | Error) {
  const repo = {
    findOne: jest.fn(() =>
      row instanceof Error ? Promise.reject(row) : Promise.resolve(row),
    ),
    upsert: jest.fn().mockResolvedValue(undefined),
  };
  const proxy = { hostReadTimeout: null as number | null };
  const service = new ProxyHostSettingsService(repo as never, proxy as never);
  return { service, repo, proxy };
}

describe('ProxyHostSettingsService', () => {
  it('loads the stored value into the proxy at boot', async () => {
    const m = make({ readTimeoutSeconds: 900 });
    await m.service.onModuleInit();
    expect(m.proxy.hostReadTimeout).toBe(900);
  });

  it('no row = null; a failing read never blocks boot', async () => {
    const none = make(null);
    await none.service.onModuleInit();
    expect(none.proxy.hostReadTimeout).toBeNull();
    const bad = make(new Error('no such table'));
    await expect(bad.service.onModuleInit()).resolves.toBeUndefined();
    expect(bad.proxy.hostReadTimeout).toBeNull();
  });

  it('saving upserts the single row and updates the in-memory value', async () => {
    const m = make(null);
    await m.service.setReadTimeout(600);
    expect(m.repo.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'default', readTimeoutSeconds: 600 }),
      ['id'],
    );
    expect(m.proxy.hostReadTimeout).toBe(600);
    await m.service.setReadTimeout(null);
    expect(m.proxy.hostReadTimeout).toBeNull();
  });

  it('reload picks up a row replaced behind its back (instance restore)', async () => {
    const m = make({ readTimeoutSeconds: 900 });
    await m.service.onModuleInit();
    m.repo.findOne.mockResolvedValueOnce({ readTimeoutSeconds: 120 });
    await m.service.reload();
    expect(m.proxy.hostReadTimeout).toBe(120);
    m.repo.findOne.mockRejectedValueOnce(new Error('gone'));
    await expect(m.service.reload()).resolves.toBeUndefined();
    expect(m.proxy.hostReadTimeout).toBe(120);
  });
});
