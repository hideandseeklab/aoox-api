import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Moves the proxy read timeout from env to the database: a single-row
 * `proxy_settings` table for the host proxy and a nullable column on `servers`.
 * Additive; null everywhere = unchanged behaviour (env `PROXY_READ_TIMEOUT`,
 * then Traefik's default).
 */
export class ProxyReadTimeout1790411000000 implements MigrationInterface {
  name = 'ProxyReadTimeout1790411000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "proxy_settings" ("id" character varying NOT NULL, "read_timeout_seconds" integer, "updated_at" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_proxy_settings" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "servers" ADD "proxy_read_timeout_seconds" integer`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "servers" DROP COLUMN "proxy_read_timeout_seconds"`,
    );
    await queryRunner.query(`DROP TABLE "proxy_settings"`);
  }
}
