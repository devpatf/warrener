import { Request } from 'express';
import { GatewayRow, PeerRow, UserRow } from '../database/database.types';

export interface UserPrincipal {
  type: 'user';
  via: 'session' | 'oauth' | 'api_key';
  user: UserRow;
  sessionId?: string;
  apiKeyId?: string;
  apiKeyName?: string;
  scopes?: string[];
  clientId?: string;
}

export type AgentPrincipal = { type: 'gateway'; gateway: GatewayRow } | { type: 'peer'; peer: PeerRow };

export interface AppRequest extends Request {
  principal?: UserPrincipal;
  agent?: AgentPrincipal;
}

export interface Actor {
  type: 'user' | 'api_key' | 'peer' | 'gateway' | 'system';
  id?: string;
  name?: string;
  ip?: string;
}

export function clientIp(req: Request): string | undefined {
  const ip = req.ip ?? req.socket?.remoteAddress;
  return ip?.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export function actorOf(req: AppRequest): Actor {
  const ip = clientIp(req);
  if (req.principal) {
    const p = req.principal;
    if (p.via === 'api_key') return { type: 'api_key', id: p.apiKeyId, name: `${p.user.email} (${p.apiKeyName})`, ip };
    return { type: 'user', id: p.user.id, name: p.user.email, ip };
  }
  if (req.agent?.type === 'gateway') return { type: 'gateway', id: req.agent.gateway.id, name: req.agent.gateway.name, ip };
  if (req.agent?.type === 'peer') return { type: 'peer', id: req.agent.peer.id, name: req.agent.peer.name, ip };
  return { type: 'system', ip };
}

export const SYSTEM: Actor = { type: 'system', name: 'system' };
