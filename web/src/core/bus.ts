// Tiny synchronous pub/sub used for transient UI signals (e.g. handshake pulses) that do not belong in the query cache.

export interface Bus<T> {
  emit(value: T): void;
  subscribe(fn: (value: T) => void): () => void;
}

export function createBus<T>(): Bus<T> {
  const subs = new Set<(value: T) => void>();
  return {
    emit(value) {
      for (const fn of subs) fn(value);
    },
    subscribe(fn) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
  };
}

/** Fires with a peer id whenever a new WireGuard handshake was observed (SSE `peer.handshake`). */
export const handshakeBus = createBus<string>();
/** Fires with a route id when a route got approved (topology "snaps" it in). */
export const routeApprovedBus = createBus<string>();
