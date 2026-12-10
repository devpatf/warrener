import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';

export type BusEvent =
  | 'revision'
  | 'peer.updated'
  | 'peer.removed'
  | 'peer.handshake'
  | 'gateway.updated'
  | 'route.updated'
  | 'exit.updated'
  | 'exit.removed'
  | 'audit';

/** In-process pub/sub for SSE and netmap waiters (single instance in v1). */
@Injectable()
export class EventBus {
  private readonly ee = new EventEmitter();

  constructor() {
    this.ee.setMaxListeners(0);
  }

  emit(event: BusEvent, data: unknown): void {
    this.ee.emit(event, data);
    this.ee.emit('*', event, data);
  }

  on(event: BusEvent, fn: (data: unknown) => void): () => void {
    this.ee.on(event, fn);
    return () => this.ee.off(event, fn);
  }

  onAny(fn: (event: BusEvent, data: unknown) => void): () => void {
    this.ee.on('*', fn);
    return () => this.ee.off('*', fn);
  }
}
