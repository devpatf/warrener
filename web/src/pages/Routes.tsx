import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { invalidate, useList } from '../api/queries';
import type { Route, RouteMode } from '../api/types';
import { routeApprovedBus } from '../core/bus';
import { formatRelative } from '../core/format';
import { Ago, useNetworkMap } from '../features/common';
import { useT } from '../i18n';
import { AddressChip, Badge, Command, NetworkTag, Skeleton } from '../ui/bits';
import { Button } from '../ui/Button';
import { useConfirm } from '../ui/Dialog';
import { Select } from '../ui/Field';
import { Callout, Card, EmptyState, L, Page, PageHeader, Tabs } from '../ui/layout';
import { useToast } from '../ui/Toast';
import s from './routes.module.css';

type Tab = 'pending' | 'approved' | 'other';

export function RoutesPage() {
  const t = useT();
  const r = t.routes;
  const toast = useToast();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const nets = useNetworkMap();
  const q = useList<Route>('/routes');
  const all = q.data?.items ?? [];
  const pending = all.filter((x) => x.status === 'pending');
  const approved = all.filter((x) => x.status === 'approved');
  const other = all.filter((x) => x.status === 'rejected' || x.status === 'disabled');
  const [tab, setTab] = useState<Tab>('pending');
  const [leaving, setLeaving] = useState<Record<string, 'approved' | 'rejected'>>({});

  const act = async (route: Route, action: 'approve' | 'reject' | 'disable') => {
    if (action === 'reject' && !(await confirm({ title: r.confirmReject(route.cidr), message: r.confirmRejectText, confirmLabel: r.reject, danger: true }))) return;
    try {
      await api.post(`/routes/${route.id}/${action}`);
      if (action !== 'disable') setLeaving((l) => ({ ...l, [route.id]: action === 'approve' ? 'approved' : 'rejected' }));
      if (action === 'approve') routeApprovedBus.emit(route.id);
      toast.ok(action === 'approve' ? r.approvedToast(route.cidr) : action === 'reject' ? r.rejectedToast(route.cidr) : r.disabledToast(route.cidr));
      window.setTimeout(() => void invalidate(qc, '/routes', '/overview', '/peers'), action === 'disable' ? 0 : 280);
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    }
  };
  const setMode = async (route: Route, mode: RouteMode) => {
    try {
      await api.patch(`/routes/${route.id}`, { mode });
      void invalidate(qc, '/routes');
      toast.ok(t.common.saved);
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    }
  };

  const table = (items: Route[], withActions: boolean) => (
    <div className={L.tableWrap}>
      <table className={L.table}>
        <thead>
          <tr>
            <th>{r.cols.cidr}</th>
            <th>{r.cols.router}</th>
            <th className={L.hideMd}>{r.cols.network}</th>
            <th>{r.cols.mode}</th>
            <th className={L.hideSm}>{withActions ? r.cols.approved : r.cols.status}</th>
            <th aria-label={t.common.actions} />
          </tr>
        </thead>
        <tbody>
          {items.map((x) => {
            const n = nets.map.get(x.networkId);
            return (
              <tr key={x.id} data-dim={!withActions}>
                <td>
                  <div className={L.stack}>
                    <AddressChip value={x.cidr} />
                    {x.description && <span className={L.cellSub}>{x.description}</span>}
                  </div>
                </td>
                <td className={L.nowrap}>{x.peerName}</td>
                <td className={L.hideMd}>{n && <NetworkTag name={n.name} color={n.color} />}</td>
                <td>
                  {withActions ? (
                    <Select inputSize="sm" value={x.mode} onChange={(e) => void setMode(x, e.target.value as RouteMode)} aria-label={r.cols.mode}>
                      <option value="masquerade">{r.modes.masquerade}</option>
                      <option value="routed">{r.modes.routed}</option>
                    </Select>
                  ) : (
                    r.modes[x.mode]
                  )}
                </td>
                <td className={`${L.hideSm} ${L.secondary} ${L.nowrap}`}>
                  {withActions ? (x.approvedBy ? r.approvedBy(x.approvedBy, formatRelative(x.approvedAt)) : '–') : <Badge>{r.status[x.status]}</Badge>}
                </td>
                <td>
                  <div className={L.rowActions}>
                    {withActions ? (
                      <Button size="sm" variant="ghost" icon="pause" onClick={() => void act(x, 'disable')}>
                        {r.disable}
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" icon="check" onClick={() => void act(x, 'approve')}>
                        {r.approve}
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <Page>
      <PageHeader title={r.title} subtitle={r.subtitle} />
      <Tabs
        label={r.title}
        value={tab}
        onChange={setTab}
        tabs={[
          { value: 'pending', label: r.tabs.pending, count: pending.length },
          { value: 'approved', label: r.tabs.approved, count: approved.length },
          { value: 'other', label: r.tabs.other, count: other.length },
        ]}
      />
      {q.isPending && <Skeleton h={96} r={10} />}
      {!q.isPending && tab === 'pending' && (
        <>
          {pending.length === 0 ? (
            <Card>
              <EmptyState title={r.emptyPending} command="sudo wrn up --key wek_… --advertise-routes 192.168.1.0/24" />
            </Card>
          ) : (
            <div className={s.pendingList}>
              {pending.map((x) => {
                const n = nets.map.get(x.networkId);
                return (
                  <article key={x.id} className={s.pending} data-leaving={leaving[x.id]}>
                    <div>
                      <div className={s.cidr}>{x.cidr}</div>
                      <div className={s.meta}>
                        <span>{r.advertisedBy(x.peerName)}</span>
                        {n && <NetworkTag name={n.name} color={n.color} />}
                        <Badge tone={x.mode === 'routed' ? 'warn' : 'outline'}>{r.modes[x.mode]}</Badge>
                        <Ago iso={x.createdAt} />
                      </div>
                      {x.description && <div className={s.desc}>{x.description}</div>}
                    </div>
                    <div className={s.btns}>
                      <Button icon="x" onClick={() => void act(x, 'reject')}>
                        {r.reject}
                      </Button>
                      <Button variant="primary" icon="check" onClick={() => void act(x, 'approve')}>
                        {r.approve}
                      </Button>
                    </div>
                    {x.mode === 'routed' && (
                      <div className={s.hint}>
                        <Callout tone="warn" icon="info">
                          <span>{r.modeHint.routed}</span>
                          <Command value={r.routedCmd(r.routerLanIp)} />
                        </Callout>
                      </div>
                    )}
                  </article>
                );
              })}
              <Callout>{r.usePolicy}</Callout>
            </div>
          )}
        </>
      )}
      {!q.isPending && tab === 'approved' && (
        <Card>{approved.length ? table(approved, true) : <EmptyState art={false} title={r.emptyApproved} />}</Card>
      )}
      {!q.isPending && tab === 'approved' && approved.length > 0 && <Callout>{r.overlapHint}</Callout>}
      {!q.isPending && tab === 'other' && <Card>{other.length ? table(other, false) : <EmptyState art={false} title={r.emptyOther} />}</Card>}
    </Page>
  );
}
