import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useList } from '../../api/queries';
import type { Peer, PeerKind } from '../../api/types';
import { useNetworkMap } from '../../features/common';
import { useT } from '../../i18n';
import { Button } from '../../ui/Button';
import { Input, Segmented, Select } from '../../ui/Field';
import { Callout, Card, EmptyState, L, Page, PageHeader } from '../../ui/layout';
import { PeerTable } from './PeerTable';
import { WireGuardDialog } from '../../features/wireguard/WireGuardDialog';

type StatusFilter = 'all' | 'online' | 'offline' | 'disabled';

function PeersPage({ kind }: { kind: PeerKind }) {
  const t = useT();
  const m = kind === 'machine' ? t.peers.machines : t.peers.devices;
  const f = t.peers.filters;
  const navigate = useNavigate();
  const nets = useNetworkMap();
  const q = useList<Peer>('/peers', { kind });
  const [search, setSearch] = useState('');
  const [network, setNetwork] = useState('');
  const [tag, setTag] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [wgOpen, setWgOpen] = useState(false);

  const all = useMemo(() => q.data?.items ?? [], [q.data]);
  const tags = useMemo(() => [...new Set(all.flatMap((p) => p.tags))].sort(), [all]);
  const counts = useMemo(
    () => ({
      all: all.length,
      online: all.filter((p) => p.online).length,
      offline: all.filter((p) => !p.online && p.status !== 'disabled').length,
      disabled: all.filter((p) => p.status === 'disabled').length,
    }),
    [all],
  );
  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return all
      .filter(
        (p) =>
          (!network || p.networkId === network) &&
          (!tag || p.tags.includes(tag)) &&
          (status === 'all' ||
            (status === 'online' && p.online) ||
            (status === 'offline' && !p.online && p.status !== 'disabled') ||
            (status === 'disabled' && p.status === 'disabled')) &&
          (!needle || [p.name, p.hostname, p.ipv4, p.ipv6, p.dnsName, p.userDisplayName ?? '', ...p.tags].some((v) => v.toLowerCase().includes(needle))),
      )
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }, [all, search, network, tag, status]);
  const filtering = !!(search || network || tag || status !== 'all');

  const cmd = kind === 'machine' ? 'curl -fsSL ' + location.origin + '/install.sh | sh && sudo wrn up --key wek_…' : `wrn login --server ${location.origin} && wrn up`;

  return (
    <Page wide>
      <PageHeader
        title={m.title}
        subtitle={m.subtitle}
        actions={
          kind === 'machine' ? (
            <>
              <Button icon="fileCode" onClick={() => setWgOpen(true)}>
                {t.peers.wireguard.addHost}
              </Button>
              <Button variant="primary" icon="key" onClick={() => navigate('/keys?new=1')}>
                {t.peers.machines.createKey}
              </Button>
            </>
          ) : (
            <Button icon="qr" onClick={() => setWgOpen(true)}>
              {t.peers.wireguard.addDevice}
            </Button>
          )
        }
      />
      {q.isError && <Callout tone="error">{t.common.loadError}</Callout>}
      {!q.isPending && all.length === 0 ? (
        <Card>
          <EmptyState
            title={m.emptyTitle}
            text={m.emptyText}
            command={cmd}
            actions={
              kind === 'machine' ? (
                <>
                  <Button icon="key" onClick={() => navigate('/keys?new=1')}>
                    {t.peers.machines.createKey}
                  </Button>
                  <Button icon="fileCode" onClick={() => setWgOpen(true)}>
                    {t.peers.wireguard.addHost}
                  </Button>
                </>
              ) : (
                <Button icon="qr" onClick={() => setWgOpen(true)}>
                  {t.peers.wireguard.addDevice}
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <>
          <div className={L.toolbar}>
            <div className={L.grow}>
              <Input icon="search" placeholder={f.search} value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t.common.search} />
            </div>
            <Select value={network} onChange={(e) => setNetwork(e.target.value)} aria-label={t.common.network}>
              <option value="">{f.allNetworks}</option>
              {nets.list.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name}
                </option>
              ))}
            </Select>
            {kind === 'machine' && tags.length > 0 && (
              <Select value={tag} onChange={(e) => setTag(e.target.value)} aria-label={t.common.tags}>
                <option value="">{f.allTags}</option>
                {tags.map((x) => (
                  <option key={x} value={x}>
                    #{x}
                  </option>
                ))}
              </Select>
            )}
            <Segmented
              label={t.common.status}
              value={status}
              onChange={setStatus}
              options={(['all', 'online', 'offline', 'disabled'] as const).map((v) => ({ value: v, label: f.status[v], count: counts[v] }))}
            />
            {filtering && (
              <Button
                variant="ghost"
                size="sm"
                icon="x"
                onClick={() => {
                  setSearch('');
                  setNetwork('');
                  setTag('');
                  setStatus('all');
                }}
              >
                {t.common.clearFilters}
              </Button>
            )}
          </div>
          <Card>
            <PeerTable peers={filtered} kind={kind} networks={nets.map} loading={q.isPending} />
            {!q.isPending && filtered.length === 0 && <EmptyState art={false} title={t.common.noResults} />}
          </Card>
        </>
      )}
      <WireGuardDialog open={wgOpen} onClose={() => setWgOpen(false)} scope="admin" kind={kind} />
    </Page>
  );
}

export const MachinesPage = () => <PeersPage kind="machine" />;
export const DevicesPage = () => <PeersPage kind="device" />;
