import { useEffect, useState, type CSSProperties } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../../api/client';
import { useApi, useApiMutation, useList } from '../../api/queries';
import type { Peer, Route, Segment } from '../../api/types';
import { formatBytes, formatDateTime, formatRelative } from '../../core/format';
import { Ago, PeerDot, TagInput, useNetworkMap } from '../../features/common';
import { useT } from '../../i18n';
import { AddressChip, Badge, Command, NetworkTag, netColor, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field, Input } from '../../ui/Field';
import { Callout, Card, CardHeader, EmptyState, L, Page, PageHeader } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import { NotFound } from '../NotFound';
import { removeIcon, usePeerActions } from './usePeerActions';
import { WireGuardDialog } from '../../features/wireguard/WireGuardDialog';
import { ConfigRoutesDialog } from '../../features/wireguard/SubnetFields';
import s from './peers.module.css';

export function PeerDetailPage() {
  const { id = '' } = useParams();
  const t = useT();
  const d = t.peers.detail;
  const navigate = useNavigate();
  const toast = useToast();
  const q = useApi<Peer>(`/peers/${id}`);
  const nets = useNetworkMap();
  const peer = q.data;
  const segs = useList<Segment>(peer ? `/networks/${peer.networkId}/segments` : null);
  const routes = useList<Route>(peer?.routeIds.length || peer?.provisioning === 'config' ? '/routes' : null, { networkId: peer?.networkId });
  const actions = usePeerActions();
  const [tags, setTags] = useState<string[] | null>(null);
  const [rename, setRename] = useState<string | null>(null);
  const [rotate, setRotate] = useState(false);
  const [editRoutes, setEditRoutes] = useState(false);
  const patch = useApiMutation((body: Partial<Peer>) => api.patch<Peer>(`/peers/${id}`, body), ['/peers', '/overview']);

  useEffect(() => setTags(null), [peer?.tags]);

  if (q.isError && q.error instanceof ApiError && q.error.status === 404) return <NotFound />;
  const net = peer ? nets.map.get(peer.networkId) : undefined;
  const seg = segs.data?.items.find((x) => x.id === peer?.segmentId);
  const myRoutes = (routes.data?.items ?? []).filter((r) => r.peerId === id);
  const backTo = peer?.kind === 'device' ? { label: t.shell.nav.devices, to: '/devices' } : { label: t.shell.nav.machines, to: '/machines' };
  const currentTags = tags ?? peer?.tags ?? [];
  const tagsDirty = tags !== null && JSON.stringify(tags) !== JSON.stringify(peer?.tags);

  return (
    <Page>
      <PageHeader
        crumbs={[backTo]}
        title={peer ? peer.name : <Skeleton w={180} h={24} />}
        titleExtra={
          peer && (
            <>
              <PeerDot peer={peer} />
              {peer.provisioning === 'config' && <Badge tone="outline">{t.peers.wireguard.badge}</Badge>}
              {peer.status !== 'active' && <Badge tone={peer.status === 'disabled' ? 'error' : 'warn'}>{t.common.peerStatus[peer.status]}</Badge>}
            </>
          )
        }
        subtitle={peer ? <span className="mono">{peer.dnsName}</span> : undefined}
        actions={
          peer && (
            <>
              <Button icon="edit" onClick={() => setRename(peer.name)}>
                {t.peers.actions.rename}
              </Button>
              {peer.provisioning === 'config' && (
                <Button icon="qr" onClick={() => setRotate(true)}>
                  {t.peers.wireguard.newConfig}
                </Button>
              )}
              {peer.status === 'disabled' ? (
                <Button icon="power" onClick={() => void actions.enable(peer)}>
                  {t.peers.actions.enable}
                </Button>
              ) : (
                <Button icon="pause" onClick={() => void actions.disable(peer)}>
                  {t.peers.actions.disable}
                </Button>
              )}
              <Button
                variant="dangerGhost"
                icon={removeIcon(peer)}
                onClick={() => void actions.remove(peer).then((ok) => ok && navigate(backTo.to))}
              >
                {actions.removeLabel(peer)}
              </Button>
            </>
          )
        }
      />

      <div className={s.grid}>
        <Card className={s.connCard} >
          <div className={s.stripe} style={{ '--c': netColor(net?.color) } as CSSProperties} />
          <CardHeader title={d.connection} icon="link" />
          <div className={L.cardBody}>
            {!peer ? (
              <Skeleton h={80} />
            ) : (
              <div className={s.metrics}>
                <div className={s.metric}>
                  <span className={s.metricLabel}>{d.handshake}</span>
                  <span className={s.metricValue}>
                    <Ago iso={peer.lastHandshakeAt} />
                  </span>
                </div>
                <div className={s.metric}>
                  <span className={s.metricLabel}>{d.received}</span>
                  <span className={s.metricValue}>{formatBytes(peer.rxBytes)}</span>
                </div>
                <div className={s.metric}>
                  <span className={s.metricLabel}>{d.sent}</span>
                  <span className={s.metricValue}>{formatBytes(peer.txBytes)}</span>
                </div>
                <div className={s.metric}>
                  <span className={s.metricLabel}>{d.endpoint}</span>
                  <span className={s.metricValue}>{peer.endpoint ? <AddressChip value={peer.endpoint} /> : '–'}</span>
                </div>
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title={d.addresses} icon="globe" />
          <div className={L.cardBody}>
            {!peer ? (
              <Skeleton h={90} />
            ) : (
              <dl className={L.dl}>
                <dt>IPv4</dt>
                <dd>
                  <AddressChip value={peer.ipv4} />
                </dd>
                <dt>IPv6</dt>
                <dd>
                  <AddressChip value={peer.ipv6} />
                </dd>
                <dt>{d.dnsName}</dt>
                <dd>
                  <AddressChip value={peer.dnsName} />
                </dd>
                <dt>{d.publicKey}</dt>
                <dd>
                  <AddressChip value={peer.publicKey} short />
                </dd>
              </dl>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title={d.details} icon="info" />
          <div className={L.cardBody}>
            {!peer ? (
              <Skeleton h={140} />
            ) : (
              <dl className={L.dl}>
                <dt>{d.kind}</dt>
                <dd>{t.common.kinds[peer.kind]}</dd>
                <dt>{t.common.network}</dt>
                <dd>{net ? <NetworkTag name={net.name} color={net.color} /> : '–'}</dd>
                <dt>{t.common.segment}</dt>
                <dd>{seg ? `${seg.name} · ` : ''}{seg && <span className="mono">{seg.ipv4Cidr}</span>}</dd>
                {peer.userDisplayName && (
                  <>
                    <dt>{d.owner}</dt>
                    <dd>{peer.userDisplayName}</dd>
                  </>
                )}
                <dt>{t.peers.wireguard.provisioning}</dt>
                <dd>{t.peers.wireguard.provisioningValues[peer.provisioning]}</dd>
                {peer.provisioning === 'agent' && (
                  <>
                    <dt>{d.hostname}</dt>
                    <dd className="mono">{peer.hostname}</dd>
                    <dt>{d.os}</dt>
                    <dd>{peer.os ?? '–'}</dd>
                    <dt>{d.version}</dt>
                    <dd className="mono">{peer.version ?? '–'}</dd>
                  </>
                )}
                <dt>{d.created}</dt>
                <dd>{formatDateTime(peer.createdAt)}</dd>
                {(peer.kind === 'device' || peer.provisioning === 'config') && (
                  <>
                    <dt>{peer.provisioning === 'config' ? t.peers.wireguard.expiresLabel : d.expires}</dt>
                    <dd>
                      {peer.expiresAt
                        ? `${formatDateTime(peer.expiresAt)} (${formatRelative(peer.expiresAt)})`
                        : peer.provisioning === 'config'
                          ? t.peers.wireguard.noExpiry
                          : '–'}
                    </dd>
                  </>
                )}
                <dt>{d.lastSeen}</dt>
                <dd>
                  <Ago iso={peer.lastSeenAt} />
                </dd>
              </dl>
            )}
          </div>
        </Card>

        {peer?.kind !== 'device' && (
          <Card>
            <CardHeader title={d.tags} icon="tag" />
            <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <Field hint={d.tagsHint}>{(fid) => <TagInput id={fid} value={currentTags} onChange={setTags} placeholder="server" />}</Field>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!tagsDirty}
                  loading={patch.isPending}
                  onClick={() =>
                    patch.mutate(
                      { tags: currentTags },
                      { onSuccess: () => toast.ok(d.tagsSaved), onError: (e) => toast.error(t.common.actionFailed, e) },
                    )
                  }
                >
                  {d.saveTags}
                </Button>
              </div>
            </div>
          </Card>
        )}

        {peer?.kind !== 'device' && (
          <Card>
            <CardHeader
              title={d.routes}
              icon="route"
              actions={
                peer?.provisioning === 'config' && (
                  <Button size="sm" icon="edit" onClick={() => setEditRoutes(true)}>
                    {t.peers.wireguard.editSubnets}
                  </Button>
                )
              }
            />
            {peer && myRoutes.length === 0 ? (
              peer.provisioning === 'config' ? (
                <EmptyState art={false} title={t.peers.wireguard.noRoutes} />
              ) : (
                <EmptyState art={false} title={d.noRoutes} text={d.advertiseHint} command={`sudo wrn up --advertise-routes 192.168.1.0/24`} />
              )
            ) : (
              <div className={L.tableWrap}>
                <table className={L.table}>
                  <tbody>
                    {myRoutes.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <AddressChip value={r.cidr} />
                        </td>
                        <td className={L.secondary}>{r.description}</td>
                        <td>{t.routes.modes[r.mode]}</td>
                        <td className={L.num}>
                          <Badge tone={r.status === 'approved' ? 'ok' : r.status === 'pending' ? 'warn' : 'neutral'}>{t.routes.status[r.status]}</Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>

      {peer?.status === 'expired' && <Callout tone="warn">{peer.provisioning === 'config' ? t.member.devices.configExpired : t.member.devices.expired}</Callout>}

      {peer?.provisioning === 'config' && <WireGuardDialog open={rotate} onClose={() => setRotate(false)} scope="admin" peer={peer} />}
      {peer?.provisioning === 'config' && peer.kind === 'machine' && (
        <ConfigRoutesDialog open={editRoutes} onClose={() => setEditRoutes(false)} peer={peer} routes={myRoutes} />
      )}

      <Dialog
        open={rename !== null}
        onClose={() => setRename(null)}
        title={d.renameTitle}
        width={420}
        onSubmit={() =>
          patch.mutate(
            { name: rename ?? '' },
            {
              onSuccess: () => {
                setRename(null);
                toast.ok(t.common.saved);
              },
              onError: (e) => toast.error(t.common.actionFailed, e),
            },
          )
        }
        footer={
          <>
            <Button onClick={() => setRename(null)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={patch.isPending} disabled={!/^[a-z0-9][a-z0-9-]{0,62}$/.test(rename ?? '')}>
              {t.common.save}
            </Button>
          </>
        }
      >
        <Field label={t.common.name} hint={d.renameHint}>
          {(fid, desc) => <Input id={fid} mono autoFocus aria-describedby={desc} value={rename ?? ''} onChange={(e) => setRename(e.target.value.toLowerCase())} />}
        </Field>
        {net && <Command value={`${rename || '…'}.${net.dnsZone}`} prompt="" />}
      </Dialog>
    </Page>
  );
}
