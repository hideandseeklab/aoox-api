import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  READ_TIMEOUT_MAX_SECONDS,
  READ_TIMEOUT_MIN_SECONDS,
} from '../proxy/read-timeout';

export class SetReadTimeoutDto {
  /** Remote server whose proxy this is; omit for the aoox host. */
  @IsOptional()
  @IsUUID()
  serverId?: string;

  /**
   * Whole seconds, 1-86400. null clears the stored value (the env variable
   * PROXY_READ_TIMEOUT applies, then Traefik's default).
   */
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(READ_TIMEOUT_MIN_SECONDS)
  @Max(READ_TIMEOUT_MAX_SECONDS)
  seconds: number | null;

  /** Agree to recreate the running proxy (a few seconds without service). */
  @IsOptional()
  @IsBoolean()
  acceptProxyRestart?: boolean;
}
