import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SetReadTimeoutDto } from './proxy-read-timeout.dto';

const check = (body: object) =>
  validateSync(plainToInstance(SetReadTimeoutDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('SetReadTimeoutDto', () => {
  it.each([1, 60, 600, 3600, 86400])('accepts %p seconds', (seconds) => {
    expect(check({ seconds })).toHaveLength(0);
  });

  it('accepts null (clear), an acceptance flag and a server id', () => {
    expect(
      check({
        seconds: null,
        acceptProxyRestart: true,
        serverId: '0b9f8c1e-3a52-4f6b-9c1d-6d7a2f4e8b10',
      }),
    ).toHaveLength(0);
  });

  it.each([0, -5, 86401, 1.5, '600', '5m', undefined])(
    'rejects %p',
    (seconds) => {
      expect(check({ seconds }).length).toBeGreaterThan(0);
    },
  );

  it('rejects a malformed server id and unknown fields', () => {
    expect(check({ seconds: 60, serverId: 'nope' })).toHaveLength(1);
    expect(check({ seconds: 60, extra: 1 })).toHaveLength(1);
  });
});
