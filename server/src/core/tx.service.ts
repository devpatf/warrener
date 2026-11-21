import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { Db, KYSELY, Trx } from '../database/database.module';
import { EventBus } from './event-bus';

export interface TxCtx {
  trx: Trx;
  /** Runs after a successful commit (events, wake-ups). */
  afterCommit(fn: () => void | Promise<void>): void;
  /** Bumps the global netmap revision inside this transaction (idempotent per tx). */
  bump(): Promise<number>;
}

/**
 * Transactions with after-commit hooks. Every change that affects a netmap
 * calls ctx.bump(), so the revision moves in the same transaction as the data;
 * the 'revision' event fires only after commit.
 */
@Injectable()
export class TxService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly bus: EventBus,
  ) {}

  async run<T>(fn: (ctx: TxCtx) => Promise<T>): Promise<T> {
    const hooks: (() => void | Promise<void>)[] = [];
    let bumped: number | null = null;
    const result = await this.db.transaction().execute(async (trx) => {
      const ctx: TxCtx = {
        trx,
        afterCommit: (f) => hooks.push(f),
        bump: async () => {
          if (bumped !== null) return bumped;
          const row = await trx
            .updateTable('revisions')
            .set({ revision: sql`revision + 1` })
            .where('id', '=', 1)
            .returning('revision')
            .executeTakeFirstOrThrow();
          bumped = Number(row.revision);
          return bumped;
        },
      };
      return fn(ctx);
    });
    if (bumped !== null) this.bus.emit('revision', { revision: bumped });
    for (const h of hooks) {
      try {
        await h();
      } catch {
        /* hooks are best effort */
      }
    }
    return result;
  }

  async currentRevision(): Promise<number> {
    const row = await this.db.selectFrom('revisions').select('revision').where('id', '=', 1).executeTakeFirstOrThrow();
    return Number(row.revision);
  }
}
