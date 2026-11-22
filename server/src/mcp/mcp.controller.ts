import { All, Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { ScopesInHandler } from '../common/decorators';
import { actorOf, AppRequest } from '../common/principal';
import { loadConfig } from '../config/configuration';
import { McpService, PROTOCOL_VERSIONS, RPC } from './mcp.service';

/**
 * MCP endpoint for admin actions (contracts §8). Admin role required (global AuthGuard default);
 * API key scopes are checked per tool. Stateless: no Mcp-Session-Id, no server-sent events.
 */
@ApiTags('mcp')
@ScopesInHandler()
@Controller('api/v1/mcp')
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @Post()
  @HttpCode(200)
  async post(@Body() body: unknown, @Req() req: AppRequest, @Res() res: Response): Promise<void> {
    // DNS rebinding protection (MCP transport spec): browsers send Origin; MCP clients don't.
    const origin = req.headers.origin;
    if (origin && origin !== new URL(loadConfig().publicUrl).origin) {
      res.status(403).json({ jsonrpc: '2.0', id: null, error: { code: RPC.INVALID_REQUEST, message: 'Origin not allowed' } });
      return;
    }
    const version = req.headers['mcp-protocol-version'];
    if (typeof version === 'string' && !PROTOCOL_VERSIONS.includes(version)) {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: RPC.INVALID_REQUEST, message: `Unsupported MCP-Protocol-Version: ${version}` } });
      return;
    }
    const out = await this.mcp.handle(body, { principal: req.principal!, actor: actorOf(req) });
    res.setHeader('Cache-Control', 'no-store');
    if (out === null) res.status(202).end();
    else res.status(200).json(out);
  }

  /** GET (server→client stream) and DELETE (session end) are not offered by a stateless server. */
  @All()
  @ApiExcludeEndpoint()
  other(@Res() res: Response): void {
    res.status(405).setHeader('Allow', 'POST').json({ statusCode: 405, error: 'Method Not Allowed', message: 'Use POST (MCP Streamable HTTP, stateless)' });
  }
}
