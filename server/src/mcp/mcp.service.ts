import { HttpException, Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { GatewaysService } from '../gateways/gateways.service';
import { NetworksService } from '../networks/networks.service';
import { OverviewService } from '../overview/overview.service';
import { ConfigPeersService } from '../peers/config-peers.service';
import { PeersService } from '../peers/peers.service';
import { PoliciesService } from '../policies/policies.service';
import { RoutesService } from '../routes/routes.service';
import { UsersService } from '../users/users.service';
import { VERSION } from '../version';
import { buildTools, mayUse, ToolCtx, ToolDef } from './tools';

/** Newest first; the first entry is offered when the client asks for an unknown version. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `Warrener manages WireGuard overlay networks (hub and spoke through a gateway).
Objects: networks (CIDRs, DNS zone, segments), peers (machines and user devices), routes (LAN subnets advertised
by subnet-router machines; pending until approved), policies (allow rules sources → destinations on services;
everything else is denied), gateways, enrollment keys, users and groups.
Changes are audited and reach the gateway within seconds. IDs are UUIDs: look them up with the list_* tools.
Use test_policy to check whether a connection is allowed before changing policies.`;

export const RPC = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL: -32603 } as const;

type Id = string | number | null;
export type RpcResponse = { jsonrpc: '2.0'; id: Id; result: unknown } | { jsonrpc: '2.0'; id: Id; error: { code: number; message: string } };

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Text for a failed tool call (the model sees it), or null for unexpected errors. */
export function toolErrorText(e: unknown): string | null {
  if (e instanceof HttpException) {
    const b = e.getResponse();
    if (typeof b !== 'object' || b === null) return String(b);
    const r = b as Record<string, unknown>;
    const msg = Array.isArray(r.message) ? r.message.join('; ') : typeof r.message === 'string' ? r.message : e.message;
    const details = r.details !== undefined && !Array.isArray(r.message) ? ` ${JSON.stringify(r.details)}` : '';
    return `${msg}${r.code ? ` (${String(r.code)})` : ''}${details}`;
  }
  const pg = e as { code?: string; constraint?: string };
  if (pg?.code === '23505') return `A resource with these values already exists (ALREADY_EXISTS, ${pg.constraint ?? 'unique'})`;
  if (pg?.code === '22P02') return 'Invalid identifier (INVALID_ID)';
  return null;
}

/**
 * MCP server (Streamable HTTP transport, stateless, JSON responses only; contracts §8): initialize, ping,
 * tools/list and tools/call. Tools wrap the same services, validation and audit trail as the REST API.
 */
@Injectable()
export class McpService {
  private readonly logger = new Logger('Mcp');
  readonly tools: ToolDef[];
  private readonly byName: Map<string, ToolDef>;

  constructor(
    overview: OverviewService,
    networks: NetworksService,
    peers: PeersService,
    configs: ConfigPeersService,
    routes: RoutesService,
    policies: PoliciesService,
    gateways: GatewaysService,
    enrollment: EnrollmentService,
    users: UsersService,
    audit: AuditService,
  ) {
    this.tools = buildTools({ overview, networks, peers, configs, routes, policies, gateways, enrollment, users, audit });
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
  }

  /** One JSON-RPC message or a batch. Returns null when nothing is to be sent back (notifications only). */
  async handle(body: unknown, ctx: ToolCtx): Promise<RpcResponse | RpcResponse[] | null> {
    if (Array.isArray(body)) {
      if (body.length === 0) return this.fail(null, RPC.INVALID_REQUEST, 'Empty batch');
      const out = (await Promise.all(body.map((m) => this.one(m, ctx)))).filter((r): r is RpcResponse => r !== null);
      return out.length ? out : null;
    }
    return this.one(body, ctx);
  }

  private fail(id: Id, code: number, message: string): RpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  private async one(msg: unknown, ctx: ToolCtx): Promise<RpcResponse | null> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return this.fail(null, RPC.INVALID_REQUEST, 'Expected a JSON-RPC 2.0 object');
    const m = msg as Record<string, unknown>;
    const rawId = m.id;
    const validId = rawId === undefined || rawId === null || typeof rawId === 'string' || typeof rawId === 'number';
    const id: Id = validId ? ((rawId as Id | undefined) ?? null) : null;
    if (m.jsonrpc !== '2.0' || !validId) return this.fail(id, RPC.INVALID_REQUEST, 'Expected a JSON-RPC 2.0 object');
    // Responses from the client (we never send requests) and notifications get no answer.
    if (typeof m.method !== 'string') return 'result' in m || 'error' in m ? null : this.fail(id, RPC.INVALID_REQUEST, 'Missing method');
    const notification = !('id' in m);
    try {
      const result = await this.dispatch(m.method, m.params, ctx);
      return notification ? null : { jsonrpc: '2.0', id, result };
    } catch (e) {
      if (notification) return null;
      if (e instanceof RpcError) return this.fail(id, e.code, e.message);
      this.logger.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
      return this.fail(id, RPC.INTERNAL, 'Internal error');
    }
  }

  private async dispatch(method: string, params: unknown, ctx: ToolCtx): Promise<unknown> {
    const p = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
    switch (method) {
      case 'initialize': {
        const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : '';
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'warrener', title: 'Warrener', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: this.tools.filter((t) => mayUse(t.scope, ctx.principal)).map(describe) };
      case 'tools/call':
        return this.call(p, ctx);
      default:
        if (method.startsWith('notifications/')) return {};
        throw new RpcError(RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private async call(p: Record<string, unknown>, ctx: ToolCtx) {
    const tool = typeof p.name === 'string' ? this.byName.get(p.name) : undefined;
    if (!tool) throw new RpcError(RPC.INVALID_PARAMS, `Unknown tool: ${String(p.name)}`);
    const args = p.arguments ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new RpcError(RPC.INVALID_PARAMS, 'arguments must be an object');
    if (!mayUse(tool.scope, ctx.principal)) {
      return errorResult(`This API key lacks the '${tool.scope}' scope needed for ${tool.name}.`);
    }
    try {
      const out = await tool.run(args as Record<string, unknown>, ctx);
      return { content: [{ type: 'text', text: JSON.stringify(out ?? { ok: true }, null, 2) }] };
    } catch (e) {
      const text = toolErrorText(e);
      if (text === null) throw e;
      return errorResult(text);
    }
  }
}

function errorResult(text: string) {
  return { content: [{ type: 'text', text }], isError: true };
}

function describe(t: ToolDef) {
  const readOnly = t.readOnly ?? t.scope === 'read';
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: { title: t.title, readOnlyHint: readOnly, destructiveHint: !readOnly && !!t.destructive, openWorldHint: false },
  };
}
