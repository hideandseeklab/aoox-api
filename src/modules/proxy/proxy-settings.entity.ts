import { Column, Entity, PrimaryColumn } from 'typeorm';

export const PROXY_SETTINGS_ID = 'default';

/** Single-row table: settings of the proxy on the aoox host (remote servers keep theirs on the `servers` row). */
@Entity({ name: 'proxy_settings' })
export class ProxySettingsRow {
  @PrimaryColumn({ type: 'varchar' })
  id: string;

  /** Traefik entrypoint read timeout in seconds; null = not set here (env, then Traefik's default). */
  @Column({ name: 'read_timeout_seconds', type: 'int', nullable: true })
  readTimeoutSeconds: number | null;

  @Column({ name: 'updated_at', type: 'timestamptz', nullable: true })
  updatedAt: Date | null;
}
