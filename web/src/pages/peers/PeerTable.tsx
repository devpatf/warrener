import { useNavigate } from 'react-router';
import type { Network, Peer } from '../../api/types';
import { formatBytes, formatRelative } from '../../core/format';
import { Ago, PeerDot, TagList } from '../../features/common';
import { useT } from '../../i18n';
import { AddressChip, Badge, NetworkTag, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { L } from '../../ui/layout';
import { Menu } from '../../ui/Menu';
import { usePeerActions } from './usePeerActions';

export function PeerTable({
  peers,
  kind,
  networks,
  loading,
  hideNetwork,
}: {
  peers: Peer[];
  kind: 'machine' | 'device' | 'mixed';
  networks: Map<string, Network>;
  loading?: boolean;
  hideNetwork?: boolean;
}) {
  const t = useT();
  const c = t.peers.cols;
  const navigate = useNavigate();
  const actions = usePeerActions();
  const showTags = kind !== 'device';
  const showUser = kind !== 'machine';

  return (
    <div className={L.tableWrap}>
      <table className={L.table}>
        <thead>
          <tr>
            <th>{c.name}</th>
            {showUser && <th className={L.hideSm}>{c.user}</th>}
            {!hideNetwork && <th className={L.hideMd}>{c.network}</th>}
            <th className={L.hideSm}>{c.addresses}</th>
            {showTags && <th className={L.hideMd}>{c.tags}</th>}
            {kind === 'device' && <th className={L.hideMd}>{c.session}</th>}
            <th className={L.hideSm}>{c.handshake}</th>
            <th className={`${L.num} ${L.hideMd}`}>{c.traffic}</th>
            <th aria-label={t.common.actions} />
          </tr>
        </thead>
        <tbody>
          {loading &&
            Array.from({ length: 6 }, (_, i) => (
              <tr key={i}>
                <td>
                  <Skeleton w={140} />
                </td>
                {showUser && (
                  <td className={L.hideSm}>
                    <Skeleton w={90} />
                  </td>
                )}
                {!hideNetwork && (
                  <td className={L.hideMd}>
                    <Skeleton w={70} />
                  </td>
                )}
                <td className={L.hideSm}>
                  <Skeleton w={110} h={20} />
                </td>
                {showTags && (
                  <td className={L.hideMd}>
                    <Skeleton w={80} />
                  </td>
                )}
                {kind === 'device' && (
                  <td className={L.hideMd}>
                    <Skeleton w={70} />
                  </td>
                )}
                <td className={L.hideSm}>
                  <Skeleton w={60} />
                </td>
                <td className={L.hideMd}>
                  <Skeleton w={70} />
                </td>
                <td />
              </tr>
            ))}
          {peers.map((p) => {
            const net = networks.get(p.networkId);
            const open = () => navigate(`/peers/${p.id}`, { viewTransition: true });
            return (
              <tr key={p.id} data-clickable="true" data-dim={!p.online || p.status !== 'active'} onClick={open}>
                <td>
                  <div className={L.cellMain}>
                    <PeerDot peer={p} />
                    <div className={L.stack}>
                      <span className={L.cellTitle}>{p.name}</span>
                      <span className={L.cellSub}>
                        <span className={`${L.showSm} mono`}>{p.ipv4} · </span>
                        {[p.hostname !== p.name ? p.hostname : null, p.provisioning === 'config' ? t.peers.wireguard.badge : p.os].filter(Boolean).join(' · ')}
                      </span>
                    </div>
                    {p.status !== 'active' && <Badge tone={p.status === 'disabled' ? 'error' : 'warn'}>{t.common.peerStatus[p.status]}</Badge>}
                  </div>
                </td>
                {showUser && <td className={`${L.hideSm} ${L.nowrap}`}>{p.userDisplayName ?? <span className={L.muted}>–</span>}</td>}
                {!hideNetwork && <td className={L.hideMd}>{net ? <NetworkTag name={net.name} color={net.color} /> : '–'}</td>}
                <td className={L.hideSm}>
                  <div className={L.stack} onClick={(e) => e.stopPropagation()}>
                    <span>
                      <AddressChip value={p.ipv4} />
                    </span>
                    <span className={`${L.cellSub} mono`} title={p.ipv6}>
                      {p.ipv6}
                    </span>
                  </div>
                </td>
                {showTags && (
                  <td className={L.hideMd}>
                    <TagList tags={p.tags} max={3} />
                  </td>
                )}
                {kind === 'device' && (
                  <td className={`${L.hideMd} ${L.nowrap} ${L.secondary}`}>
                    {p.expiresAt ? (new Date(p.expiresAt) > new Date() ? t.peers.sessionEnds(formatRelative(p.expiresAt)) : t.peers.sessionEnded) : p.provisioning === 'config' ? t.peers.wireguard.noExpiry : t.peers.noSession}
                  </td>
                )}
                <td className={`${L.hideSm} ${L.nowrap} ${L.secondary}`}>
                  <Ago iso={p.lastHandshakeAt} />
                </td>
                <td className={`${L.num} ${L.hideMd} ${L.nowrap} ${L.secondary}`}>
                  ↓ {formatBytes(p.rxBytes)} <span className={L.muted}>·</span> ↑ {formatBytes(p.txBytes)}
                </td>
                <td onClick={(e) => e.stopPropagation()}>
                  <div className={L.rowActions}>
                    <Menu
                      items={actions.menu(p, open)}
                      trigger={(tp) => (
                        <Button size="sm" variant="ghost" iconOnly icon="more" {...tp}>
                          {t.common.moreActions}
                        </Button>
                      )}
                    />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
