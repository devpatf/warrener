import { useEffect, useState, type CSSProperties } from 'react';
import { Link, useNavigate, useSearchParams, useViewTransitionState } from 'react-router';
import { api } from '../../api/client';
import { useApiMutation } from '../../api/queries';
import type { Network } from '../../api/types';
import { useNetworkMap } from '../../features/common';
import { useT } from '../../i18n';
import { AddressChip, netColor, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Callout, EmptyState, Page, PageHeader } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import { draftFrom, draftToBody, NetworkForm } from './NetworkForm';
import s from './networks.module.css';

function NetworkCard({ n }: { n: Network }) {
  const t = useT();
  const to = `/networks/${n.id}`;
  const transitioning = useViewTransitionState(to);
  const share = n.peerCount ? n.onlineCount / n.peerCount : 0;
  return (
    <Link to={to} viewTransition className={s.netCard} style={{ '--c': netColor(n.color) } as CSSProperties}>
      <div className={s.netHead}>
        <div>
          <div className={s.netName} style={transitioning ? { viewTransitionName: 'page-title' } : undefined}>
            {n.name}
          </div>
          <div className={s.netSlug}>{n.dnsZone}</div>
        </div>
      </div>
      <div className={s.netDesc}>{n.description}</div>
      <div className={s.netChips}>
        <AddressChip value={n.ipv4Cidr} />
        <AddressChip value={n.ipv6Cidr} />
      </div>
      <div className={s.onlineBar} aria-hidden>
        <div className={s.onlineFill} style={{ '--v': share } as CSSProperties} />
      </div>
      <div className={s.netStats}>
        <span>
          <b>{n.onlineCount}</b>
          {t.common.online.toLowerCase()}
        </span>
        <span>
          <b>{n.peerCount}</b>
          {t.networks.peers(n.peerCount).replace(/^\d+\s*/, '')}
        </span>
        <span>
          <b>{n.mtu}</b>MTU
        </span>
      </div>
    </Link>
  );
}

export function NetworksPage() {
  const t = useT();
  const nm = t.networks;
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const nets = useNetworkMap();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(draftFrom());
  const create = useApiMutation((body: Record<string, unknown>) => api.post<Network>('/networks', body), ['/networks', '/overview']);

  useEffect(() => {
    if (params.get('new')) {
      setDraft(draftFrom());
      setOpen(true);
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  return (
    <Page>
      <PageHeader
        title={nm.title}
        subtitle={nm.subtitle}
        actions={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              setDraft(draftFrom());
              setOpen(true);
            }}
          >
            {nm.create}
          </Button>
        }
      />
      {nets.isError && <Callout tone="error">{t.common.loadError}</Callout>}
      {nets.isPending ? (
        <div className={s.grid}>
          {[0, 1, 2].map((i) => (
            <div key={i} className={s.netCard} style={{ '--c': 'var(--line)' } as CSSProperties}>
              <Skeleton w="40%" h={16} />
              <Skeleton w="70%" />
              <Skeleton w="90%" h={22} />
              <Skeleton w="100%" h={4} />
            </div>
          ))}
        </div>
      ) : nets.list.length === 0 ? (
        <EmptyState
          title={nm.emptyTitle}
          text={nm.emptyText}
          actions={
            <Button variant="primary" icon="plus" onClick={() => setOpen(true)}>
              {nm.create}
            </Button>
          }
        />
      ) : (
        <div className={s.grid}>
          {nets.list.map((n) => (
            <NetworkCard key={n.id} n={n} />
          ))}
        </div>
      )}

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={nm.form.createTitle}
        description={nm.form.createText}
        width={640}
        onSubmit={() =>
          create.mutate(draftToBody(draft, true), {
            onSuccess: (n) => {
              setOpen(false);
              toast.ok(nm.form.created(n.name));
              navigate(`/networks/${n.id}`);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!draft.name || !draft.slug}>
              {t.common.create}
            </Button>
          </>
        }
      >
        <NetworkForm draft={draft} onChange={setDraft} isNew />
      </Dialog>
    </Page>
  );
}
