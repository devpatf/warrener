import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { useQueries } from '@tanstack/react-query';
import { api } from '../api/client';
import { queryKey, useList } from '../api/queries';
import type { AuditEvent, Group, ListResponse, Network, Peer, Segment, User } from '../api/types';
import { formatRelative } from '../core/format';
import { useT } from '../i18n';
import { StatusDot, Tag, type DotState } from '../ui/bits';
import { Icon } from '../ui/Icon';
import s from './common.module.css';

export function useNetworkMap() {
  const q = useList<Network>('/networks');
  const map = useMemo(() => new Map((q.data?.items ?? []).map((n) => [n.id, n])), [q.data]);
  return { ...q, map, list: q.data?.items ?? [] };
}

export function useGroupMap() {
  const q = useList<Group>('/groups');
  const map = useMemo(() => new Map((q.data?.items ?? []).map((n) => [n.id, n])), [q.data]);
  return { ...q, map, list: q.data?.items ?? [] };
}

export function useUserMap() {
  const q = useList<User>('/users');
  const map = useMemo(() => new Map((q.data?.items ?? []).map((n) => [n.id, n])), [q.data]);
  return { ...q, map, list: q.data?.items ?? [] };
}

export function usePeerMap() {
  const q = useList<Peer>('/peers');
  const map = useMemo(() => new Map((q.data?.items ?? []).map((n) => [n.id, n])), [q.data]);
  return { ...q, map, list: q.data?.items ?? [] };
}

export function useAllSegments(networks: Network[]) {
  const results = useQueries({
    queries: networks.map((n) => ({
      queryKey: queryKey(`/networks/${n.id}/segments`, { limit: 500 }),
      queryFn: ({ signal }: { signal: AbortSignal }) => api.get<ListResponse<Segment>>(`/networks/${n.id}/segments`, { limit: 500 }, signal),
    })),
  });
  const items = results.flatMap((r) => r.data?.items ?? []);
  const key = items.map((x) => x.id).join();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => items, [key]);
}

export function peerDotState(p: Pick<Peer, 'online' | 'status'>): DotState {
  if (p.status === 'disabled') return 'error';
  if (p.status === 'expired') return 'warn';
  return p.online ? 'online' : 'offline';
}

export function PeerDot({ peer }: { peer: Pick<Peer, 'id' | 'online' | 'status'> }) {
  const t = useT();
  const label = peer.status !== 'active' ? t.common.peerStatus[peer.status] : peer.online ? t.common.online : t.common.offline;
  return <StatusDot state={peerDotState(peer)} peerId={peer.id} label={label} />;
}

/** Relative time that refreshes itself every 15 s. */
export function Ago({ iso }: { iso: string | null | undefined }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((x) => x + 1), 15_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <time dateTime={iso ?? undefined} title={iso ? new Date(iso).toLocaleString() : undefined}>
      {formatRelative(iso)}
    </time>
  );
}

export function TagList({ tags, max = 4 }: { tags: string[]; max?: number }) {
  if (!tags.length) return <span style={{ color: 'var(--text-3)' }}>–</span>;
  return (
    <span className={s.tags}>
      {tags.slice(0, max).map((t) => (
        <Tag key={t}>{t}</Tag>
      ))}
      {tags.length > max && <span className={s.more}>+{tags.length - max}</span>}
    </span>
  );
}

/** Chip-style tag editor (Enter or comma adds, Backspace removes). */
export function TagInput({ value, onChange, placeholder, id }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; id?: string }) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const add = () => {
    const v = draft.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
    if (v && !value.includes(v)) onChange([...value, v]);
    setDraft('');
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === ' ') {
      e.preventDefault();
      add();
    } else if (e.key === 'Backspace' && !draft && value.length) onChange(value.slice(0, -1));
  };
  return (
    <div className={s.tagInput} onClick={(e) => (e.currentTarget.querySelector('input') as HTMLInputElement)?.focus()}>
      {value.map((v) => (
        <span key={v} className={s.tagChip}>
          {v}
          <button type="button" onClick={() => onChange(value.filter((x) => x !== v))} aria-label={t.access.selector.remove(v)}>
            <Icon name="x" size={11} strokeWidth={2} />
          </button>
        </span>
      ))}
      <input id={id} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={onKey} onBlur={add} placeholder={value.length ? '' : placeholder} />
    </div>
  );
}

export function auditText(t: ReturnType<typeof useT>, ev: AuditEvent): string {
  return t.audit.actions[ev.action] ?? ev.action;
}

export function auditTone(action: string): 'ok' | 'warn' | 'error' | 'signal' | 'neutral' {
  if (/failed|reject|revoke|delete|remove|disable/.test(action)) return action.includes('failed') ? 'error' : 'warn';
  if (/approve|connect|enroll|login$/.test(action)) return 'ok';
  if (/create|update|advertise/.test(action)) return 'signal';
  return 'neutral';
}
