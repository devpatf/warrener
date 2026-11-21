import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useApi, useList } from '../api/queries';
import type { FlowEnd, Overview, Route } from '../api/types';
import { endKey, flowKey, Topology } from '../canvas/Topology';
import { useAuth } from '../core/auth';
import { Ago, auditText, auditTone } from '../features/common';
import { useT } from '../i18n';
import { netColor, RollingNumber, Skeleton, StatusDot } from '../ui/bits';
import { Button } from '../ui/Button';
import { Icon, type IconName } from '../ui/Icon';
import { Callout, Card, CardHeader, EmptyState, Page, PageHeader } from '../ui/layout';
import s from './overview.module.css';

function Tile({ to, label, icon, children, sub, subTone }: { to: string; label: string; icon: IconName; children: React.ReactNode; sub?: React.ReactNode; subTone?: 'warn' }) {
  return (
    <Link to={to} className={s.tile} viewTransition>
      <div className={s.tileHead}>
        <span>{label}</span>
        <Icon name={icon} size={16} />
      </div>
      {children}
      {sub && (
        <div className={s.tileSub} data-tone={subTone}>
          {sub}
        </div>
      )}
    </Link>
  );
}

/** Accessible companion of the topology: every allowed direction as a list (hover/focus highlights the edge). */
function FlowList({ overview, routes, active, onActive }: { overview: Overview; routes: Route[]; active: string | null; onActive: (k: string | null) => void }) {
  const t = useT();
  const o = t.overview.topology;
  const { segments = [], flows = [], networks, peers } = overview.topology;
  const multiNet = new Set(peers.map((p) => p.networkId)).size > 1;
  const End = ({ e }: { e: FlowEnd }) => {
    if (e.kind === 'route') {
      const r = routes.find((x) => x.id === e.id);
      return (
        <span className={s.flowEnd}>
          <span className={s.lgRoute} />
          <span className="mono">{r?.cidr ?? o.route}</span>
        </span>
      );
    }
    const seg = segments.find((x) => x.id === e.id);
    const net = networks.find((n) => n.id === seg?.networkId);
    return (
      <span className={s.flowEnd} title={seg?.ipv4Cidr}>
        <span className={s.flowSwatch} style={{ background: netColor(net?.color) }} />
        {multiNet && net && <span className={s.flowNet}>{net.name} /</span>}
        <span>{seg?.name ?? '?'}</span>
      </span>
    );
  };
  return (
    <section className={s.flows} aria-labelledby="flows-title">
      <div className={s.flowsHead}>
        <h3 id="flows-title">{o.flowsTitle}</h3>
        <p>{o.flowsHint}</p>
      </div>
      {flows.length === 0 ? (
        <p className={s.flowsEmpty}>{o.noFlows}</p>
      ) : (
        <ul className={s.flowList}>
          {flows.map((f) => {
            const k = flowKey(f);
            const mesh = endKey(f.from) === endKey(f.to);
            return (
              <li
                key={k}
                className={s.flowRow}
                data-active={active === k}
                tabIndex={0}
                onMouseEnter={() => !mesh && onActive(k)}
                onMouseLeave={() => onActive(null)}
                onFocus={() => !mesh && onActive(k)}
                onBlur={() => onActive(null)}
              >
                <span className={s.flowPair}>
                  <End e={f.from} />
                  {mesh ? (
                    <span className={s.flowMesh} title={o.meshHint(segments.find((x) => x.id === f.from.id)?.name ?? '')}>
                      ↻ {o.mesh}
                    </span>
                  ) : (
                    <>
                      <span className={s.flowArrow} aria-label="→">
                        →
                      </span>
                      <End e={f.to} />
                    </>
                  )}
                </span>
                <span className={s.flowPolicies}>
                  <span className="sr-only">{o.allowedBy}</span>
                  {f.policies.map((p) => (
                    <Link key={p.id} to={`/access/${p.id}`} className="mono" onFocus={() => !mesh && onActive(k)}>
                      {p.name}
                    </Link>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function OverviewPage() {
  const t = useT();
  const o = t.overview;
  const { user } = useAuth();
  const navigate = useNavigate();
  const q = useApi<Overview>('/overview', undefined, { refetchInterval: 10_000 });
  const routes = useList<Route>('/routes', { status: 'approved' });
  const d = q.data;
  const c = d?.counts;
  const gw = d?.gateway;
  const [activeFlow, setActiveFlow] = useState<string | null>(null);

  return (
    <Page wide>
      <PageHeader title={o.title} subtitle={user ? o.greeting(user.displayName) : undefined} />

      {!!c?.routesPending && (
        <Callout icon="route">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <span>{o.pendingCallout(c.routesPending)}</span>
            <Button size="sm" onClick={() => navigate('/routes')} iconRight="arrowRight">
              {o.review}
            </Button>
          </div>
        </Callout>
      )}

      <div className={s.tiles}>
        <Tile to="/machines" label={o.tiles.peersOnline} icon="network" sub={c ? o.tiles.ofTotal(c.peersTotal) : <Skeleton w={80} />}>
          <div className={s.tileValue}>{c ? <RollingNumber value={c.peersOnline} /> : <Skeleton w={48} h={30} />}</div>
        </Tile>
        <Tile to="/devices" label={o.tiles.devices} icon="device" sub={c ? o.tiles.machines(c.machines) : <Skeleton w={100} />}>
          <div className={s.tileValue}>{c ? <RollingNumber value={c.devicesActive} /> : <Skeleton w={48} h={30} />}</div>
        </Tile>
        <Tile
          to="/routes"
          label={o.tiles.routes}
          icon="route"
          sub={c ? (c.routesPending ? o.tiles.pending(c.routesPending) : o.tiles.noPending) : <Skeleton w={90} />}
          subTone={c?.routesPending ? 'warn' : undefined}
        >
          <div className={s.tileValue}>{c ? <RollingNumber value={c.routesApproved} /> : <Skeleton w={48} h={30} />}</div>
        </Tile>
        <Tile
          to="/gateways"
          label={o.tiles.gateway}
          icon="gateway"
          sub={
            !d ? (
              <Skeleton w={120} />
            ) : gw ? (
              gw.appliedRevision === gw.currentRevision ? (
                o.tiles.inSync(gw.currentRevision)
              ) : (
                o.tiles.applying(gw.appliedRevision ?? 0, gw.currentRevision)
              )
            ) : undefined
          }
        >
          <div className={s.tileValueSmall}>
            {!d ? (
              <Skeleton w={90} h={22} />
            ) : gw ? (
              <>
                <StatusDot state={gw.online ? 'online' : 'error'} />
                {gw.name}
                <span className={s.tileUnit}>{gw.online ? o.tiles.gwOnline : o.tiles.gwOffline}</span>
              </>
            ) : (
              <span className={s.tileUnit}>{o.tiles.gwNone}</span>
            )}
          </div>
        </Tile>
      </div>

      <div className={s.main}>
        <Card className={s.topoCard}>
          <CardHeader
            title={o.topology.title}
            sub={d ? o.topology.sub(c!.peersOnline, c!.peersTotal) : undefined}
            icon="network"
          />
          <div className={s.topo}>
            {!d ? (
              <div style={{ display: 'grid', placeItems: 'center', height: '100%' }}>
                <Skeleton w={220} h={220} r={110} />
              </div>
            ) : d.topology.peers.length === 0 ? (
              <EmptyState title={o.topology.emptyTitle} text={o.topology.emptyText} command="sudo wrn up --key wek_…" />
            ) : (
              <Topology
                networks={d.topology.networks}
                segments={d.topology.segments}
                peers={d.topology.peers}
                flows={d.topology.flows}
                routes={routes.data?.items}
                gatewayName={gw?.name}
                gatewayOnline={gw?.online ?? false}
                onSelect={(id) => navigate(`/peers/${id}`)}
                activeFlow={activeFlow}
                onFlowHover={setActiveFlow}
                labels={{
                  gateway: o.topology.gateway,
                  offline: t.common.offline,
                  rx: o.topology.rx,
                  tx: o.topology.tx,
                  route: o.topology.route,
                  mesh: o.topology.mesh,
                  meshHint: o.topology.meshHint,
                  allowedBy: o.topology.allowedBy,
                  peers: o.topology.peers,
                  mayReach: o.topology.mayReach,
                  reachableFrom: o.topology.reachableFrom,
                }}
              />
            )}
          </div>
          {d && d.topology.peers.length > 0 && (
            <div className={s.legend}>
              {d.topology.networks.map((n) => {
                const ps = d.topology.peers.filter((p) => p.networkId === n.id);
                if (!ps.length) return null;
                return (
                  <span key={n.id} className={s.legendItem}>
                    <span style={{ width: 9, height: 9, borderRadius: 2, background: netColor(n.color) }} />
                    {n.name}
                    <span className={s.legendCount}>
                      {ps.filter((p) => p.online).length}/{ps.length}
                    </span>
                  </span>
                );
              })}
              <span className={s.legendSpacer} />
              <span className={s.legendItem}>
                <span className={s.lgMachine} />
                {o.topology.legendMachine}
              </span>
              <span className={s.legendItem}>
                <span className={s.lgDevice} />
                {o.topology.legendDevice}
              </span>
              <span className={s.legendItem}>
                <span className={s.lgRoute} />
                {o.topology.legendRoute}
              </span>
              <span className={s.legendItem}>
                <span className={s.lgOffline} />
                {o.topology.legendOffline}
              </span>
              {d.topology.flows && (
                <span className={s.legendItem}>
                  <svg width="18" height="9" viewBox="0 0 18 9" aria-hidden className={s.lgFlow}>
                    <path d="M1 4.5h11" strokeDasharray="2.5 3" />
                    <path d="M11 1.5 16 4.5 11 7.5z" className={s.lgFlowHead} />
                  </svg>
                  {o.topology.legendFlow}
                </span>
              )}
            </div>
          )}
          {d && d.topology.flows && d.topology.peers.length > 0 && (
            <FlowList
              overview={d}
              routes={routes.data?.items ?? []}
              active={activeFlow}
              onActive={setActiveFlow}
            />
          )}
        </Card>

        <div className={s.eventsWrap}>
        <Card className={s.events}>
          <CardHeader
            title={o.events.title}
            icon="audit"
            actions={
              <Button size="sm" variant="ghost" iconRight="arrowRight" onClick={() => navigate('/audit')}>
                {o.events.all}
              </Button>
            }
          />
          <ul className={s.eventList}>
            {!d &&
              Array.from({ length: 7 }, (_, i) => (
                <li key={i} className={s.event}>
                  <span />
                  <Skeleton w={`${60 + ((i * 17) % 35)}%`} />
                  <Skeleton w={40} />
                </li>
              ))}
            {d?.recentEvents.length === 0 && <li className={s.event}>{o.events.empty}</li>}
            {d?.recentEvents.map((ev) => (
              <li key={ev.id} className={s.event}>
                <span className={s.eventDot} data-tone={auditTone(ev.action)} />
                <span className={s.eventText}>
                  <b>{ev.action === 'auth.login_failed' ? (ev.targetName ?? ev.actorName) : (ev.actorName ?? t.audit.system)}</b> {auditText(t, ev)}
                  {ev.targetName && ev.targetName !== ev.actorName && ev.action !== 'auth.login_failed' && (
                    <>
                      {' '}
                      <b className={/[\d:]\/\d/.test(ev.targetName) ? 'mono' : undefined}>{ev.targetName}</b>
                    </>
                  )}
                </span>
                <span className={s.eventTime}>
                  <Ago iso={ev.at} />
                </span>
              </li>
            ))}
          </ul>
        </Card>
        </div>
      </div>
    </Page>
  );
}
