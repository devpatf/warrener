import { Controller, Get, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { MemberAllowed } from '../common/decorators';
import { AppRequest } from '../common/principal';
import { BusEvent, EventBus } from '../core/event-bus';

export const HEARTBEAT_MS = 25_000;

/** Which events a member may see: only their own devices (and revisions). */
export function visibleToMember(event: BusEvent, data: unknown, userId: string, ownPeerIds: Set<string>): boolean {
  if (event === 'revision') return true;
  if (event === 'peer.updated') return (data as { userId?: string }).userId === userId;
  if (event === 'peer.handshake' || event === 'peer.removed') return ownPeerIds.has((data as { id: string }).id);
  return false;
}

@ApiTags('events')
@Controller('api/v1/events')
export class EventsController {
  constructor(private readonly bus: EventBus) {}

  /** Server-Sent Events stream (contracts §2), heartbeat comment every 25 s. */
  @MemberAllowed()
  @Get()
  stream(@Req() req: AppRequest, @Res() res: Response) {
    const user = req.principal!.user;
    const admin = user.role === 'admin';
    const own = new Set<string>();
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(': connected\n\n');
    const send = (event: BusEvent, data: unknown) => {
      if (!admin) {
        if (event === 'peer.updated' && (data as { userId?: string }).userId === user.id) own.add((data as { id: string }).id);
        if (!visibleToMember(event, data, user.id, own)) return;
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const off = this.bus.onAny(send);
    const hb = setInterval(() => res.write(': heartbeat\n\n'), HEARTBEAT_MS);
    req.on('close', () => {
      clearInterval(hb);
      off();
    });
  }
}
