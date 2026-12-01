import { ServiceUnavailableException } from '@nestjs/common';

/** Minimal client for the OCI Distribution (Docker Registry HTTP API v2). */

export interface RegistryCredentials {
  username?: string | null;
  password?: string | null;
}

export interface TagInfo {
  name: string;
  digest: string;
  /** Sum of layer sizes in bytes, when the manifest exposes it. */
  size: number | null;
}

const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
].join(', ');

export class RegistryClientError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RegistryClientError';
  }
}

/** A registry that answers 502/503/504 is still booting or restarting. */
const UNAVAILABLE_STATUSES = new Set([502, 503, 504]);
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Short, secret-free cause of a failed fetch (`ECONNREFUSED`, `ECONNRESET`,
 * `timeout`...). Node wraps the socket error in `TypeError: fetch failed`, the
 * code sits on `cause`. Never includes the URL. Pure.
 */
export function describeFetchFailure(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return 'timeout';
    }
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause && typeof cause === 'object') {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === 'string') return code;
    }
    const code = (err as Error & { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'connection failed';
}

/** 503 for "the registry cannot be reached right now" (e.g. it is restarting). */
export class RegistryUnreachableException extends ServiceUnavailableException {
  constructor(cause: string) {
    super(
      `The registry is not reachable right now (it may be restarting). Try again in a few seconds. (${cause})`,
    );
  }
}

export class RegistryClient {
  constructor(
    /** Base URL including scheme, e.g. `http://localhost:5000`. */
    private readonly baseUrl: string,
    private readonly creds: RegistryCredentials = {},
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { ...extra };
    if (this.creds.username && this.creds.password) {
      const token = Buffer.from(
        `${this.creds.username}:${this.creds.password}`,
      ).toString('base64');
      h.Authorization = `Basic ${token}`;
    }
    return h;
  }

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: this.headers(init.headers as Record<string, string>),
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      throw new RegistryUnreachableException(describeFetchFailure(err));
    }
    if (UNAVAILABLE_STATUSES.has(res.status)) {
      throw new RegistryUnreachableException(`HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new RegistryClientError(
        res.status,
        `${init.method ?? 'GET'} ${path} -> ${res.status}`,
      );
    }
    return res;
  }

  /** `GET /v2/` — true when reachable and credentials are accepted. */
  async check(): Promise<void> {
    await this.request('/v2/');
  }

  async listRepositories(): Promise<string[]> {
    const res = await this.request('/v2/_catalog?n=1000');
    const body = (await res.json()) as { repositories?: string[] };
    return body.repositories ?? [];
  }

  async listTagNames(repository: string): Promise<string[]> {
    const res = await this.request(`/v2/${repository}/tags/list`);
    const body = (await res.json()) as { tags?: string[] | null };
    return body.tags ?? [];
  }

  async getTag(repository: string, tag: string): Promise<TagInfo> {
    const res = await this.request(`/v2/${repository}/manifests/${tag}`, {
      headers: { Accept: MANIFEST_ACCEPT },
    });
    const digest = res.headers.get('docker-content-digest') ?? '';
    const manifest = (await res.json()) as {
      config?: { size?: number };
      layers?: { size?: number }[];
    };
    const size = manifest.layers
      ? manifest.layers.reduce((sum, l) => sum + (l.size ?? 0), 0) +
        (manifest.config?.size ?? 0)
      : null;
    return { name: tag, digest, size };
  }

  /** Deletion is by digest; requires `storage.delete.enabled` on the registry. */
  async deleteManifest(repository: string, digest: string): Promise<void> {
    await this.request(`/v2/${repository}/manifests/${digest}`, {
      method: 'DELETE',
    });
  }
}
