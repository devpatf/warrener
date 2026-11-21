import { Logger } from '@nestjs/common';
import { Pool, types } from 'pg';

// bigint (int8) → JS number. Counters (bytes, revisions) stay far below 2^53.
types.setTypeParser(20, (v) => Number(v));

export function createPool(connectionString: string, name = 'Database', max = 10): Pool {
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
  });
  const logger = new Logger(name);
  pool.on('error', (err: Error) => logger.warn(`Idle database connection failed: ${err.message}`));
  return pool;
}

function transient(err: unknown): boolean {
  const code = (err as { code?: string })?.code ?? '';
  return ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', '57P03'].includes(code);
}

/** Waits (with backoff) until Postgres accepts connections. */
export async function waitForDatabase(pool: Pool, log: (m: string) => void, maxWaitMs = 120_000): Promise<void> {
  const started = Date.now();
  let delay = 1000;
  for (;;) {
    try {
      const c = await pool.connect();
      c.release();
      return;
    } catch (err) {
      if (!transient(err) || Date.now() - started + delay > maxWaitMs) throw err;
      log(`Database not reachable (${(err as Error).message}); retrying in ${delay / 1000}s`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15_000);
    }
  }
}
