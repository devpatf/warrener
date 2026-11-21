import { useState } from 'react';
import { useApi, useList } from '../../api/queries';
import type { Peer, Resource } from '../../api/types';
import { useT } from '../../i18n';
import { AddressChip, Badge, Skeleton } from '../../ui/bits';
import { Select } from '../../ui/Field';
import { Card, EmptyState, L, Page, PageHeader } from '../../ui/layout';
import { ServiceChip } from '../access/selectors';

export function MyResourcesPage() {
  const t = useT();
  const r = t.member.resources;
  const devices = useList<Peer>('/me/devices');
  const [peerId, setPeerId] = useState('');
  const q = useApi<{ items: Resource[] }>('/me/resources', { peerId: peerId || undefined });
  const items = q.data?.items ?? [];
  return (
    <Page>
      <PageHeader
        title={r.title}
        subtitle={r.subtitle}
        actions={
          (devices.data?.items.length ?? 0) > 1 && (
            <Select value={peerId} onChange={(e) => setPeerId(e.target.value)} aria-label={r.device}>
              <option value="">{r.allDevices}</option>
              {devices.data?.items.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </Select>
          )
        }
      />
      <Card>
        {q.isPending ? (
          <div className={L.cardBody}>
            <Skeleton h={120} />
          </div>
        ) : items.length === 0 ? (
          <EmptyState title={r.empty} />
        ) : (
          <div className={L.tableWrap}>
            <table className={L.table}>
              <thead>
                <tr>
                  <th>{r.cols.name}</th>
                  <th>{r.cols.address}</th>
                  <th className={L.hideSm}>{r.cols.services}</th>
                  <th className={L.hideSm}>{r.cols.via}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((x, i) => (
                  <tr key={i}>
                    <td>
                      <div className={L.stack}>
                        <span className={L.cellTitle}>{x.name}</span>
                        {x.dnsName && <span className={`${L.cellSub} mono`}>{x.dnsName}</span>}
                      </div>
                    </td>
                    <td>
                      <div className={L.chips}>
                        <AddressChip value={x.address} />
                        {x.dnsName && (
                          <span className={L.hideMd} style={{ display: 'contents' }}>
                            <AddressChip value={x.dnsName} dim />
                          </span>
                        )}
                      </div>
                    </td>
                    <td className={L.hideSm}>
                      <div className={L.chips}>
                        {x.services.map((s, j) => (
                          <ServiceChip key={j} svc={s} />
                        ))}
                      </div>
                    </td>
                    <td className={L.hideSm}>
                      <Badge tone="outline">{r.via[x.via]}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </Page>
  );
}
