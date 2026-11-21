import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Db, KYSELY } from '../database/database.module';
import { sha256Hex } from '../crypto/crypto.service';
import { unauthorized } from '../common/errors';
import { AppRequest } from '../common/principal';

/**
 * Authenticates agents by bearer token: wgt_ (gateway) or wpt_ (peer).
 * 401 codes (contracts §4): TOKEN_REVOKED, SESSION_EXPIRED, PEER_DISABLED.
 */
@Injectable()
export class AgentGuard implements CanActivate {
  constructor(@Inject(KYSELY) private readonly db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const auth = req.headers.authorization;
    if (!auth?.startsWith('Bearer ')) throw unauthorized('Missing agent token', 'TOKEN_REVOKED');
    const token = auth.slice(7).trim();
    const hash = sha256Hex(token);
    if (token.startsWith('wgt_')) {
      const g = await this.db.selectFrom('gateways').selectAll().where('agent_token_hash', '=', hash).executeTakeFirst();
      if (!g) throw unauthorized('Gateway token revoked', 'TOKEN_REVOKED');
      req.agent = { type: 'gateway', gateway: g };
      return true;
    }
    if (token.startsWith('wpt_')) {
      const p = await this.db.selectFrom('peers').selectAll().where('agent_token_hash', '=', hash).executeTakeFirst();
      if (!p) throw unauthorized('Peer token revoked', 'TOKEN_REVOKED');
      await assertPeerUsable(this.db, p);
      req.agent = { type: 'peer', peer: p };
      if (!p.last_seen_at || Date.now() - p.last_seen_at.getTime() > 10_000) {
        await this.db.updateTable('peers').set({ last_seen_at: new Date() }).where('id', '=', p.id).execute();
      }
      return true;
    }
    throw unauthorized('Invalid agent token', 'TOKEN_REVOKED');
  }
}

export async function assertPeerUsable(
  db: Db,
  p: { status: string; expires_at: Date | null; kind: string; user_id: string | null },
): Promise<void> {
  if (p.status === 'disabled') throw unauthorized('Peer is disabled', 'PEER_DISABLED');
  if (p.status === 'expired' || (p.expires_at && p.expires_at.getTime() <= Date.now())) {
    throw unauthorized('Device session expired', 'SESSION_EXPIRED');
  }
  if (p.kind === 'device' && p.user_id) {
    const u = await db.selectFrom('users').select('status').where('id', '=', p.user_id).executeTakeFirst();
    if (!u || u.status !== 'active') throw unauthorized('Owner account is not active', 'PEER_DISABLED');
  }
}
