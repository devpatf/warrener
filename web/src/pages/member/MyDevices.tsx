import { type CSSProperties } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../../api/client';
import { useApiMutation, useList } from '../../api/queries';
import type { Network, Peer } from '../../api/types';
import { formatRelative } from '../../core/format';
import { Ago, PeerDot } from '../../features/common';
import { useT } from '../../i18n';
import { AddressChip, NetworkTag, netColor, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { useConfirm } from '../../ui/Dialog';
import { Callout, Card, EmptyState, L, Page, PageHeader } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import s from './member.module.css';

function SessionRing({ peer, ttl }: { peer: Peer; ttl: number }) {
  const left = peer.expiresAt ? Math.max(0, new Date(peer.expiresAt).getTime() - Date.now()) / 1000 : 0;
  const v = ttl > 0 ? Math.min(1, left / ttl) : 0;
  const r = 15;
  const c = 2 * Math.PI * r;
  return (
    <svg className={s.ring} width="38" height="38" viewBox="0 0 38 38" aria-hidden>
      <circle className={s.ringTrack} cx="19" cy="19" r={r} />
      <circle className={s.ringFill} cx="19" cy="19" r={r} strokeDasharray={c} strokeDashoffset={c * (1 - v)} />
    </svg>
  );
}

export function MyDevicesPage() {
  const t = useT();
  const m = t.member.devices;
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useList<Peer>('/me/devices', undefined, { refetchInterval: 30_000 });
  const nets = useList<Network>('/networks', { joinable: true });
  const netMap = new Map((nets.data?.items ?? []).map((n) => [n.id, n]));
  const del = useApiMutation((id: string) => api.del(`/me/devices/${id}`), ['/me/devices']);
  const items = q.data?.items ?? [];

  return (
    <Page>
      <PageHeader
        title={m.title}
        subtitle={m.subtitle}
        actions={
          <Button icon="download" onClick={() => navigate('/connect')}>
            {m.howTo}
          </Button>
        }
      />
      {q.isPending && (
        <div className={s.devices}>
          {[0, 1].map((i) => (
            <div key={i} className={s.device} style={{ '--c': 'var(--line)' } as CSSProperties}>
              <Skeleton w="50%" h={18} />
              <Skeleton w="80%" h={22} />
              <Skeleton w="60%" h={36} />
            </div>
          ))}
        </div>
      )}
      {!q.isPending && items.length === 0 && (
        <Card>
          <EmptyState
            title={m.emptyTitle}
            text={m.emptyText}
            command={`wrn login --server ${location.origin} && wrn up`}
            actions={
              <Button variant="primary" icon="download" onClick={() => navigate('/connect')}>
                {m.howTo}
              </Button>
            }
          />
        </Card>
      )}
      <div className={s.devices}>
        {items.map((p) => {
          const n = netMap.get(p.networkId);
          const expired = p.status === 'expired' || (p.expiresAt && new Date(p.expiresAt) < new Date());
          return (
            <article key={p.id} className={s.device} style={{ '--c': netColor(n?.color) } as CSSProperties}>
              <div className={s.devHead}>
                <PeerDot peer={p} />
                <span className={s.devName}>{p.name}</span>
                {n && <NetworkTag name={n.name} color={n.color} />}
              </div>
              <div className={L.chips}>
                <AddressChip value={p.ipv4} />
                <AddressChip value={p.ipv6} dim />
              </div>
              {expired ? (
                <Callout tone="warn">{m.expired}</Callout>
              ) : (
                <div className={s.session}>
                  <SessionRing peer={p} ttl={n?.deviceSessionTtlSeconds ?? 43200} />
                  <div className={s.sessionText}>
                    <span>{m.session}</span>
                    <b>{p.expiresAt ? m.sessionLeft(formatRelative(p.expiresAt)) : '–'}</b>
                  </div>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                <span className={L.muted} style={{ fontSize: 'var(--fs-sm)' }}>
                  {p.hostname} · <Ago iso={p.lastHandshakeAt} />
                </span>
                <Button
                  size="sm"
                  variant="dangerGhost"
                  icon="logout"
                  onClick={async () => {
                    if (!(await confirm({ title: m.confirm(p.name), message: m.confirmText, danger: true, confirmLabel: m.disconnect }))) return;
                    del.mutate(p.id, { onSuccess: () => toast.ok(m.disconnected), onError: (e) => toast.error(t.common.actionFailed, e) });
                  }}
                >
                  {m.disconnect}
                </Button>
              </div>
            </article>
          );
        })}
      </div>
    </Page>
  );
}
