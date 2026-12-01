import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AddDomainDto } from '../add-domain/add-domain.dto';
import { UpdateDomainDto } from './update-domain.dto';
import { UpdateDomainService } from './update-domain.service';

const CERT = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'wildcard',
  domains: ['*.example.com'],
};

function make(
  domain: Record<string, unknown> | null,
  opts: { proxyRunning?: boolean; serverId?: string | null } = {},
) {
  const app = { id: 'app1', serverId: opts.serverId ?? null };
  const domainsRepo = {
    findOne: jest.fn().mockResolvedValue(domain),
    save: jest.fn((d: unknown) => Promise.resolve(d)),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const events: string[] = [];
  const runner = {
    applyRuntimeConfig: jest.fn(() => {
      events.push('apply');
      return Promise.resolve();
    }),
  };
  const handle = { label: 'handle' };
  const proxy = {
    localSettings: {
      httpPort: 80,
      httpsPort: 443,
      acmeEmail: null,
      acmeStaging: false,
    },
    statusOn: jest
      .fn()
      .mockResolvedValue({ running: opts.proxyRunning ?? true }),
    provisionOn: jest.fn().mockResolvedValue(undefined),
    ensureAcmeResolver: jest.fn().mockResolvedValue(false),
  };
  const certs = {
    findOrFail: jest.fn().mockResolvedValue(CERT),
    assertCovers: jest.fn(),
  };
  const certSync = {
    sync: jest.fn(() => {
      events.push('sync');
      return Promise.resolve({ certificates: 1, proxyRecreated: false });
    }),
  };
  const proxyConfig = {
    assertMiddlewaresExist: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new UpdateDomainService(
    {
      findOwnedOrFail: jest.fn().mockResolvedValue(app),
      domains: domainsRepo,
    } as never,
    runner as never,
    proxy as never,
    { forServer: jest.fn().mockResolvedValue(handle) } as never,
    {
      findOrFail: jest.fn().mockResolvedValue({
        proxyHttpPort: 8080,
        proxyHttpsPort: 8443,
        acmeEmail: null,
        acmeStaging: false,
      }),
    } as never,
    certs as never,
    certSync as never,
    proxyConfig as never,
    { refresh: jest.fn().mockResolvedValue(undefined) } as never,
    { get: jest.fn().mockResolvedValue(null) } as never,
    {
      connectionName: jest.fn().mockResolvedValue(null),
      sync: jest.fn().mockResolvedValue(null),
      cleanup: jest.fn().mockResolvedValue(null),
    } as never,
  );
  return {
    svc,
    domainsRepo,
    runner,
    proxy,
    certs,
    certSync,
    proxyConfig,
    events,
    handle,
  };
}

const row = (extra: Record<string, unknown> = {}) => ({
  id: 'd1',
  applicationId: 'app1',
  host: 'app.example.com',
  https: true,
  certificateId: null,
  certificate: null,
  middlewares: [],
  createdAt: new Date(),
  ...extra,
});

describe('UpdateDomainService', () => {
  it('assigns a certificate: validates coverage, syncs, then recreates the container', async () => {
    const t = make(row());
    const dto = await t.svc.execute('owner', 'app1', 'd1', {
      certificateId: CERT.id,
    });
    expect(t.certs.assertCovers).toHaveBeenCalledWith(
      ['app.example.com'],
      CERT.domains,
    );
    expect(t.domainsRepo.update).toHaveBeenCalledWith('d1', {
      certificateId: CERT.id,
    });
    expect(t.events).toEqual(['sync', 'apply']);
    expect(t.certSync.sync).toHaveBeenCalledWith(
      t.handle,
      expect.any(Object),
      null,
    );
    expect(dto).toMatchObject({
      certificateId: CERT.id,
      certificateName: 'wildcard',
      host: 'app.example.com',
    });
  });

  it('never uses save(): that would write the null relation over certificate_id', async () => {
    const t = make(row({ certificateId: CERT.id }));
    await t.svc.execute('owner', 'app1', 'd1', { middlewares: ['a@file'] });
    expect(t.domainsRepo.save).not.toHaveBeenCalled();
  });

  it('puts the previous assignment back and answers 502 when the certificate cannot be written', async () => {
    const t = make(row({ certificateId: 'old-cert' }));
    t.certSync.sync.mockRejectedValue(new Error('ssh down'));
    await expect(
      t.svc.execute('owner', 'app1', 'd1', { certificateId: CERT.id }),
    ).rejects.toBeInstanceOf(BadGatewayException);
    expect(t.domainsRepo.update).toHaveBeenLastCalledWith('d1', {
      certificateId: 'old-cert',
      middlewares: [],
      certMode: 'http',
    });
    expect(t.runner.applyRuntimeConfig).not.toHaveBeenCalled();
  });

  it('provisions a proxy that is not running before the labels appear', async () => {
    const t = make(row(), { proxyRunning: false });
    await t.svc.execute('owner', 'app1', 'd1', { certificateId: CERT.id });
    expect(t.proxy.provisionOn).toHaveBeenCalledTimes(1);
  });

  it('back to ACME: makes sure the running proxy has the resolver and reports a recreate', async () => {
    const t = make(row({ certificateId: CERT.id }));
    t.proxy.ensureAcmeResolver.mockResolvedValueOnce(true);
    const dto = await t.svc.execute('owner', 'app1', 'd1', {
      certificateId: null,
    });
    expect(t.proxy.ensureAcmeResolver).toHaveBeenCalledWith(
      t.handle,
      t.proxy.localSettings,
    );
    expect(dto.proxyRecreated).toBe(true);
    // before the labels are applied
    expect(t.proxy.ensureAcmeResolver.mock.invocationCallOrder[0]).toBeLessThan(
      t.runner.applyRuntimeConfig.mock.invocationCallOrder[0],
    );
  });

  it('assigning an uploaded certificate does not need the ACME resolver', async () => {
    const t = make(row());
    await t.svc.execute('owner', 'app1', 'd1', { certificateId: CERT.id });
    expect(t.proxy.ensureAcmeResolver).not.toHaveBeenCalled();
  });

  it('on a remote app syncs that server, not the host', async () => {
    const t = make(row(), { serverId: 'srv1' });
    await t.svc.execute('owner', 'app1', 'd1', { certificateId: CERT.id });
    expect(t.certSync.sync).toHaveBeenCalledWith(
      t.handle,
      expect.objectContaining({ httpPort: 8080 }),
      'srv1',
    );
  });

  it('null goes back to ACME: clears the column, syncs (drops the files) and recreates', async () => {
    const t = make(row({ certificateId: CERT.id }));
    const dto = await t.svc.execute('owner', 'app1', 'd1', {
      certificateId: null,
    });
    expect(t.certs.findOrFail).not.toHaveBeenCalled();
    expect(t.domainsRepo.update).toHaveBeenCalledWith('d1', {
      certificateId: null,
    });
    expect(t.proxy.statusOn).not.toHaveBeenCalled();
    expect(t.events).toEqual(['sync', 'apply']);
    expect(dto).toMatchObject({ certificateId: null, certificateName: null });
  });

  it('unassigning from a domain that never had one does nothing to the proxy', async () => {
    const t = make(row());
    await t.svc.execute('owner', 'app1', 'd1', { certificateId: null });
    expect(t.certSync.sync).not.toHaveBeenCalled();
    expect(t.runner.applyRuntimeConfig).not.toHaveBeenCalled();
  });

  it('refuses a certificate on a plain-http domain, and one that does not cover the host', async () => {
    const plain = make(row({ https: false }));
    await expect(
      plain.svc.execute('owner', 'app1', 'd1', { certificateId: CERT.id }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(plain.domainsRepo.update).not.toHaveBeenCalled();

    const uncovered = make(row());
    uncovered.certs.assertCovers.mockImplementation(() => {
      throw new BadRequestException('does not cover');
    });
    await expect(
      uncovered.svc.execute('owner', 'app1', 'd1', { certificateId: CERT.id }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(uncovered.domainsRepo.update).not.toHaveBeenCalled();
    expect(uncovered.certSync.sync).not.toHaveBeenCalled();
  });

  it('404s a domain that is not on this application', async () => {
    const t = make(null);
    await expect(
      t.svc.execute('owner', 'app1', 'nope', { certificateId: null }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('UpdateDomainService middlewares', () => {
  it('sets middlewares: validates them on the proxy of the app, saves, recreates once', async () => {
    const t = make(row());
    const dto = await t.svc.execute('owner', 'app1', 'd1', {
      middlewares: ['auth@file', 'auth@file', 'hdrs@file'],
    });
    expect(t.proxyConfig.assertMiddlewaresExist).toHaveBeenCalledWith(null, [
      'auth@file',
      'hdrs@file',
    ]);
    // only the changed column is written: the certificate column is untouched
    expect(t.domainsRepo.update).toHaveBeenCalledWith('d1', {
      middlewares: ['auth@file', 'hdrs@file'],
    });
    // no certificate involved: nothing is written to the certificate volume
    expect(t.certSync.sync).not.toHaveBeenCalled();
    expect(t.runner.applyRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(dto.middlewares).toEqual(['auth@file', 'hdrs@file']);
  });

  it('checks against the remote server of a remote app', async () => {
    const t = make(row(), { serverId: 'srv1' });
    await t.svc.execute('owner', 'app1', 'd1', { middlewares: ['a@file'] });
    expect(t.proxyConfig.assertMiddlewaresExist).toHaveBeenCalledWith('srv1', [
      'a@file',
    ]);
  });

  it('refuses a middleware that is not defined: nothing saved, nothing recreated', async () => {
    const t = make(row());
    t.proxyConfig.assertMiddlewaresExist.mockRejectedValue(
      new BadRequestException('Middleware "x@file" does not exist'),
    );
    await expect(
      t.svc.execute('owner', 'app1', 'd1', { middlewares: ['x@file'] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(t.domainsRepo.update).not.toHaveBeenCalled();
    expect(t.runner.applyRuntimeConfig).not.toHaveBeenCalled();
  });

  it('an empty list clears them, the same list again is a no-op', async () => {
    const t = make(row({ middlewares: ['a@file'] }));
    const cleared = await t.svc.execute('owner', 'app1', 'd1', {
      middlewares: [],
    });
    expect(cleared.middlewares).toEqual([]);
    expect(t.runner.applyRuntimeConfig).toHaveBeenCalledTimes(1);
    const same = make(row({ middlewares: ['a@file'] }));
    await same.svc.execute('owner', 'app1', 'd1', { middlewares: ['a@file'] });
    expect(same.domainsRepo.update).not.toHaveBeenCalled();
    expect(same.runner.applyRuntimeConfig).not.toHaveBeenCalled();
  });

  it('changing only the middlewares keeps the assigned certificate and its name', async () => {
    const t = make(row({ certificateId: CERT.id }));
    const dto = await t.svc.execute('owner', 'app1', 'd1', {
      middlewares: ['a@file'],
    });
    expect(t.certSync.sync).not.toHaveBeenCalled();
    // regression: this PATCH used to null certificate_id in the database
    const written = (
      t.domainsRepo.update.mock.calls as unknown as [string, object][]
    ).map((c) => c[1]);
    expect(written).toEqual([{ middlewares: ['a@file'] }]);
    expect(written.every((w) => !('certificateId' in w))).toBe(true);
    expect(dto).toMatchObject({
      certificateId: CERT.id,
      certificateName: 'wildcard',
      middlewares: ['a@file'],
    });
  });

  it('certMode-only and DNS-only PATCHes keep certificate_id out of the update', async () => {
    const mode = make(row({ certificateId: null, certMode: 'http' }));
    (mode.svc as unknown as { dnsBindings: unknown }).dnsBindings = {
      get: jest.fn().mockResolvedValue({}),
    };
    await mode.svc.execute('owner', 'app1', 'd1', { certMode: 'dns' });
    expect(mode.domainsRepo.update).toHaveBeenCalledWith('d1', {
      certMode: 'dns',
    });

    const dns = make(row({ certificateId: CERT.id, dnsProxied: false }));
    (
      dns.svc['domainDns'] as unknown as { connectionName: jest.Mock }
    ).connectionName = jest.fn().mockResolvedValue('cf');
    await dns.svc.execute('owner', 'app1', 'd1', {
      dnsConnectionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      dnsProxied: true,
    });
    expect(dns.domainsRepo.update).toHaveBeenCalledWith('d1', {
      dnsConnectionId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      dnsProxied: true,
    });
    expect(dns.domainsRepo.save).not.toHaveBeenCalled();
  });

  it('changing only the certificate keeps the middlewares and does not re-validate them', async () => {
    const t = make(row({ middlewares: ['a@file'] }));
    const dto = await t.svc.execute('owner', 'app1', 'd1', {
      certificateId: CERT.id,
    });
    expect(t.proxyConfig.assertMiddlewaresExist).not.toHaveBeenCalled();
    expect(dto.middlewares).toEqual(['a@file']);
  });

  it('a body with neither field is a 400', async () => {
    const t = make(row());
    await expect(
      t.svc.execute('owner', 'app1', 'd1', {}),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('the DTO takes name@file lists only', async () => {
    const check = (body: object) =>
      validate(plainToInstance(UpdateDomainDto, body));
    expect(await check({ middlewares: ['a@file', 'b-1@file'] })).toHaveLength(
      0,
    );
    expect(await check({ middlewares: [] })).toHaveLength(0);
    for (const bad of [
      ['a@docker'],
      ['A@file'],
      ['a b@file'],
      ['a@file,b@file'],
      ['a'],
      [1],
      'a@file',
    ]) {
      expect((await check({ middlewares: bad })).length).toBeGreaterThan(0);
    }
  });
});

describe('domain DTOs', () => {
  const update = (body: object) =>
    validate(plainToInstance(UpdateDomainDto, body));
  const add = (body: object) => validate(plainToInstance(AddDomainDto, body));

  it('PATCH takes a uuid, null or an empty string', async () => {
    expect(await update({ certificateId: CERT.id })).toHaveLength(0);
    expect(await update({ certificateId: null })).toHaveLength(0);
    expect(await update({ certificateId: '' })).toHaveLength(0);
    expect((await update({ certificateId: 'nope' })).length).toBeGreaterThan(0);
    // both keys are optional at the DTO level; the service wants at least one
    expect(await update({})).toHaveLength(0);
  });

  it('POST accepts certificateId omitted, null, "" or a uuid, and rejects junk', async () => {
    const base = { host: 'app.example.com', https: true };
    expect(await add(base)).toHaveLength(0);
    expect(await add({ ...base, certificateId: null })).toHaveLength(0);
    expect(await add({ ...base, certificateId: '' })).toHaveLength(0);
    expect(await add({ ...base, certificateId: CERT.id })).toHaveLength(0);
    expect((await add({ ...base, certificateId: 'x' })).length).toBeGreaterThan(
      0,
    );
  });
});
