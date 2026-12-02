import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateInstanceEnvDto } from './update-instance-env.dto';

const check = (body: object) =>
  validateSync(plainToInstance(UpdateInstanceEnvDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
  });

describe('UpdateInstanceEnvDto', () => {
  it('is optional', () => {
    expect(check({})).toHaveLength(0);
  });

  it('rejects proxyReadTimeout: it moved to the proxy settings (database)', () => {
    const errors = check({ proxyReadTimeout: '5m' });
    expect(errors).toHaveLength(1);
    expect(errors[0].constraints).toHaveProperty('whitelistValidation');
  });
});
