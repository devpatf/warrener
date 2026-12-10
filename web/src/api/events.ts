import { useEffect, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { API_BASE } from './client';
import { invalidate, queryKey } from './queries';
import { handshakeBus, routeApprovedBus } from '../core/bus';
import type { AuditEvent, ListResponse, Overview, Peer, Route } from './types';

// Live updates from GET /api/v1/events (SSE). Events patch or invalidate the TanStack Query cache.

export type LiveState = 'connecting' | 'live' | 'offline';
let liveState: LiveState = 'connecting';
const liveSubs = new Set<() => void>();
function setLive(s: LiveState) {
  if (s === liveState) return;
  liveState = s;
  liveSubs.forEach((f) => f());
}
export function useLiveState(): LiveState {
  return useSyncExternalStore(
    (cb) => {
      liveSubs.add(cb);
      return () => liveSubs.delete(cb);
    },
    () => liveState,
  );
}

function patchPeerLists(qc: QueryClient, id: string, patch: (p: Peer) => Peer) {
  qc.setQueriesData<ListResponse<Peer>>({ queryKey: queryKey('/peers') }, (old) => {
    if (!old || !Array.isArray((old as ListResponse<Peer>).items)) return old;
    return { ...old, items: old.items.map((p) => (p.id === id ? patch(p) : p)) };
  });
  qc.setQueriesData<Peer>({ queryKey: queryKey(`/peers/${id}`) }, (old) => (old && 'id' in old ? patch(old) : old));
}

function handle(qc: QueryClient, type: string, data: unknown) {
  switch (type) {
    case 'peer.handshake': {
      const d = data as { id: string; lastHandshakeAt: string; rxBytes: number; txBytes: number };
      patchPeerLists(qc, d.id, (p) => ({ ...p, lastHandshakeAt: d.lastHandshakeAt, rxBytes: d.rxBytes, txBytes: d.txBytes, online: true }));
      handshakeBus.emit(d.id);
      break;
    }
    case 'peer.updated': {
      const peer = data as Peer;
      patchPeerLists(qc, peer.id, () => peer);
      qc.setQueryData<Overview>(queryKey('/overview'), (old) =>
        old
          ? {
              ...old,
              topology: {
                ...old.topology,
                peers: old.topology.peers.map((p) => (p.id === peer.id ? { ...p, online: peer.online, name: peer.name } : p)),
              },
            }
          : old,
      );
      void invalidate(qc, '/overview', '/networks', '/me');
      break;
    }
    case 'peer.removed':
      void invalidate(qc, '/peers', '/overview', '/networks', '/me');
      break;
    case 'gateway.updated':
      void invalidate(qc, '/gateways', '/overview');
      break;
    case 'route.updated': {
      const r = data as Route;
      if (r.status === 'approved') routeApprovedBus.emit(r.id);
      void invalidate(qc, '/routes', '/overview', '/peers');
      break;
    }
    case 'exit.updated':
    case 'exit.removed':
      // ExitNode or { id }: the list, pending badge and profile labels all come from /exit-nodes and /exit-profiles.
      void invalidate(qc, '/exit-nodes', '/exit-profiles');
      break;
    case 'audit': {
      const ev = data as AuditEvent;
      qc.setQueryData<Overview>(queryKey('/overview'), (old) =>
        old && !old.recentEvents.some((e) => e.id === ev.id) ? { ...old, recentEvents: [ev, ...old.recentEvents].slice(0, 10) } : old,
      );
      void invalidate(qc, '/audit');
      break;
    }
    case 'revision':
      void invalidate(qc, '/gateways');
      break;
  }
}

const EVENT_TYPES = ['revision', 'peer.updated', 'peer.removed', 'peer.handshake', 'gateway.updated', 'route.updated', 'exit.updated', 'exit.removed', 'audit'];

/** Opens the SSE stream while mounted (inside the authenticated shell). Reconnects with backoff. */
export function useLiveEvents(enabled: boolean) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    let es: EventSource | null = null;
    let retry = 0;
    let timer: number | undefined;
    let closed = false;

    const connect = () => {
      setLive('connecting');
      es = new EventSource(`${API_BASE}/events`, { withCredentials: true });
      es.onopen = () => {
        retry = 0;
        setLive('live');
      };
      es.onerror = () => {
        es?.close();
        if (closed) return;
        setLive('offline');
        const delay = Math.min(30_000, 1000 * 2 ** retry) * (0.7 + Math.random() * 0.6);
        retry++;
        timer = window.setTimeout(connect, delay);
      };
      for (const type of EVENT_TYPES) {
        es.addEventListener(type, (ev) => {
          try {
            handle(qc, type, JSON.parse((ev as MessageEvent<string>).data));
          } catch {
            /* malformed event: ignore */
          }
        });
      }
    };
    connect();
    return () => {
      closed = true;
      window.clearTimeout(timer);
      es?.close();
    };
  }, [enabled, qc]);
}
