import * as path from 'path';
import 'dotenv/config';

export interface AppConfig {
  nodeEnv: string;
  production: boolean;
  port: number;
  databaseUrl: string;
  publicUrl: string;
  masterEncryptionKey: string;
  jwtSecret: string;
  bootstrapAdminEmail?: string;
  bootstrapAdminPassword?: string;
  webDistDir: string;
  downloadsDir?: string;
  trustProxy: boolean | number | string;
  swaggerEnabled: boolean;
  /** Long-poll hold time for GET /netmap (ms). */
  netmapHoldMs: number;
  /** Disables @nestjs/throttler (tests). */
  rateLimitDisabled: boolean;
  sessionTtlHours: number;
}

let cached: AppConfig | null = null;

function bool(v: string | undefined, def: boolean): boolean {
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, fresh = false): AppConfig {
  if (cached && !fresh && env === process.env) return cached;
  const nodeEnv = env.NODE_ENV ?? 'development';
  const production = nodeEnv === 'production';
  const tp = env.TRUST_PROXY;
  const cfg: AppConfig = {
    nodeEnv,
    production,
    port: Number(env.PORT ?? 3300),
    databaseUrl: env.DATABASE_URL ?? '',
    publicUrl: (env.PUBLIC_URL ?? 'http://localhost:3300').replace(/\/+$/, ''),
    masterEncryptionKey: env.MASTER_ENCRYPTION_KEY ?? '',
    jwtSecret: env.JWT_SECRET ?? '',
    bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL || undefined,
    bootstrapAdminPassword: env.BOOTSTRAP_ADMIN_PASSWORD || undefined,
    webDistDir: path.resolve(env.WEB_DIST_DIR ?? path.join(__dirname, '..', '..', '..', 'web', 'dist')),
    downloadsDir: env.DOWNLOADS_DIR ? path.resolve(env.DOWNLOADS_DIR) : undefined,
    trustProxy:
      tp === undefined || tp === '' ? false : /^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp,
    swaggerEnabled: bool(env.SWAGGER_ENABLED, !production),
    netmapHoldMs: Number(env.NETMAP_HOLD_MS ?? 50_000),
    rateLimitDisabled: bool(env.RATE_LIMIT_DISABLED, false),
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 24 * 7),
  };
  if (env === process.env) cached = cfg;
  return cfg;
}

/** Throws with a readable list of problems; called once at startup. */
export function validateConfig(cfg: AppConfig): void {
  const errors: string[] = [];
  if (!/^postgres(ql)?:\/\//.test(cfg.databaseUrl)) errors.push('DATABASE_URL must be a postgres:// URL');
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) errors.push('PORT must be 1-65535');
  try {
    const u = new URL(cfg.publicUrl);
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error();
  } catch {
    errors.push('PUBLIC_URL must be an http(s) URL');
  }
  if (Buffer.from(cfg.masterEncryptionKey, 'base64').length !== 32) {
    errors.push('MASTER_ENCRYPTION_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)');
  }
  if (cfg.jwtSecret.length < 32) errors.push('JWT_SECRET must be at least 32 characters');
  if (!!cfg.bootstrapAdminEmail !== !!cfg.bootstrapAdminPassword) {
    errors.push('BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must be set together');
  }
  if (cfg.bootstrapAdminPassword && cfg.bootstrapAdminPassword.length < 10) {
    errors.push('BOOTSTRAP_ADMIN_PASSWORD must be at least 10 characters');
  }
  if (!(cfg.netmapHoldMs > 0)) errors.push('NETMAP_HOLD_MS must be > 0');
  if (errors.length) throw new Error(`Invalid configuration:\n  - ${errors.join('\n  - ')}`);
}

export function resetConfigCache(): void {
  cached = null;
}
