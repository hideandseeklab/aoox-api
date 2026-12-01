import {
  RegistryClientError,
  RegistryUnreachableException,
} from '../registry-client';
import { TestRegistryService } from './test-registry.service';

describe('TestRegistryService', () => {
  const run = (failure: unknown) => {
    const registries = {
      clientFor: jest.fn().mockResolvedValue({
        check: jest.fn().mockRejectedValue(failure),
      }),
    };
    return new TestRegistryService(registries as never).execute('id');
  };

  it('reports an unreachable registry with the 503 message', async () => {
    const err = new RegistryUnreachableException('ECONNREFUSED');
    await expect(run(err)).resolves.toEqual({
      ok: false,
      message: err.message,
    });
  });

  it('keeps the wording for rejected credentials and other HTTP errors', async () => {
    await expect(run(new RegistryClientError(401, 'x'))).resolves.toEqual({
      ok: false,
      message: 'Registry rejected the credentials',
    });
    await expect(run(new RegistryClientError(404, 'x'))).resolves.toEqual({
      ok: false,
      message: 'Registry responded with HTTP 404',
    });
  });
});
