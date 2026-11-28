import { useState, type CSSProperties } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { api, ApiError } from '../../api/client';
import { useApi, useApiMutation, useList } from '../../api/queries';
import type { DnsRecord, Network, Peer, Segment, SegmentPurpose } from '../../api/types';
import { formatDuration } from '../../core/format';
import { useT } from '../../i18n';
import { AddressChip, Badge, CapacityBar, netColor, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Dialog, useConfirm } from '../../ui/Dialog';
import { Field, Input, Select } from '../../ui/Field';
import { Callout, Card, CardHeader, EmptyState, L, Page, PageHeader, Tabs } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import { NotFound } from '../NotFound';
import { PeerTable } from '../peers/PeerTable';
import { draftFrom, draftToBody, NetworkForm, type NetworkDraft } from './NetworkForm';
import s from './networks.module.css';

type Tab = 'segments' | 'peers' | 'dns' | 'settings';

function SegmentsTab({ network }: { network: Network }) {
  const t = useT();
  const sg = t.networks.detail.segments;
  const toast = useToast();
  const confirm = useConfirm();
  const q = useList<Segment>(`/networks/${network.id}/segments`);
  // undefined = closed, null = new segment, Segment = editing that one
  const [edit, setEdit] = useState<Segment | null | undefined>(undefined);
  const empty = { name: '', purpose: 'custom' as SegmentPurpose, ipv4Cidr: '', ipv6Cidr: '' };
  const [form, setForm] = useState(empty);
  const save = useApiMutation(() => {
    if (!edit) {
      return api.post(`/networks/${network.id}/segments`, { name: form.name, purpose: form.purpose, ipv4Cidr: form.ipv4Cidr || undefined, ipv6Cidr: form.ipv6Cidr || undefined });
    }
    // Only send what changed: prefixes are rejected while the segment has peers, even when unchanged values are re-sent.
    const body: Record<string, string> = {};
    if (form.name !== edit.name) body.name = form.name;
    if (form.purpose !== edit.purpose) body.purpose = form.purpose;
    if (form.ipv4Cidr && form.ipv4Cidr !== edit.ipv4Cidr) body.ipv4Cidr = form.ipv4Cidr;
    if (form.ipv6Cidr && form.ipv6Cidr !== edit.ipv6Cidr) body.ipv6Cidr = form.ipv6Cidr;
    return api.patch(`/segments/${edit.id}`, body);
  }, [`/networks/${network.id}`, '/overview']);
  const openCreate = () => {
    setForm(empty);
    setEdit(null);
  };
  const openEdit = (seg: Segment) => {
    setForm({ name: seg.name, purpose: seg.purpose, ipv4Cidr: seg.ipv4Cidr, ipv6Cidr: seg.ipv6Cidr });
    setEdit(seg);
  };
  const locked = !!edit && edit.usedAddresses > 0;
  const del = useApiMutation((id: string) => api.del(`/segments/${id}`), [`/networks/${network.id}`]);

  return (
    <Card>
      <CardHeader
        title={sg.title}
        actions={
          <Button size="sm" icon="plus" onClick={openCreate}>
            {sg.add}
          </Button>
        }
      />
      <div className={L.cardBody} style={{ paddingBottom: 0 }}>
        <p className={L.secondary}>{sg.text}</p>
      </div>
      <div className={L.tableWrap}>
        <table className={L.table}>
          <thead>
            <tr>
              <th>{t.common.name}</th>
              <th className={L.hideSm}>IPv4</th>
              <th className={L.hideMd}>IPv6</th>
              <th>{sg.usage}</th>
              <th aria-label={t.common.actions} />
            </tr>
          </thead>
          <tbody>
            {q.isPending && (
              <tr>
                <td colSpan={5}>
                  <Skeleton h={60} />
                </td>
              </tr>
            )}
            {q.data?.items.map((seg) => (
              <tr key={seg.id}>
                <td>
                  <div className={L.stack}>
                    <span className={s.segName}>{seg.name}</span>
                    <span className={L.cellSub}>
                      {sg.purpose[seg.purpose]}
                      <span className={`${L.showSm} mono`}> · {seg.ipv4Cidr}</span>
                    </span>
                  </div>
                </td>
                <td className={L.hideSm}>
                  <AddressChip value={seg.ipv4Cidr} />
                </td>
                <td className={L.hideMd}>
                  <AddressChip value={seg.ipv6Cidr} dim />
                </td>
                <td className={s.capCell}>
                  <CapacityBar used={seg.usedAddresses} capacity={seg.capacity} color={network.color} label={sg.usage} />
                </td>
                <td>
                  <div className={L.rowActions}>
                    <Button size="sm" variant="ghost" iconOnly icon="edit" onClick={() => openEdit(seg)}>
                      {sg.edit}
                    </Button>
                    {seg.purpose === 'custom' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon="trash"
                        onClick={async () => {
                          if (!(await confirm({ title: sg.deleteTitle(seg.name), message: sg.deleteText, danger: true, confirmLabel: t.common.delete }))) return;
                          del.mutate(seg.id, { onError: (e) => toast.error(t.common.actionFailed, e), onSuccess: () => toast.ok(t.common.deleted) });
                        }}
                      >
                        {t.common.delete}
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Dialog
        open={edit !== undefined}
        onClose={() => setEdit(undefined)}
        title={edit ? sg.editTitle(edit.name) : sg.addTitle}
        width={520}
        onSubmit={() =>
          save.mutate(undefined, {
            onSuccess: () => {
              setEdit(undefined);
              toast.ok(t.common.saved);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setEdit(undefined)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!form.name}>
              {edit ? t.common.save : t.common.create}
            </Button>
          </>
        }
      >
        {locked && <Callout>{sg.prefixLocked(edit.usedAddresses)}</Callout>}
        <div className={L.formGrid}>
          <Field label={t.common.name}>{(id) => <Input id={id} mono autoFocus required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value.toLowerCase() })} />}</Field>
          <Field label={sg.purposeLabel}>
            {(id) => (
              <Select id={id} value={form.purpose} onChange={(e) => setForm({ ...form, purpose: e.target.value as SegmentPurpose })}>
                {(['custom', 'machines', 'devices'] as const).map((p) => (
                  <option key={p} value={p}>
                    {sg.purpose[p]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="IPv4" optional={edit ? undefined : t.networks.form.auto}>
            {(id) => (
              <Input
                id={id}
                mono
                disabled={locked}
                required={!!edit}
                placeholder={network.ipv4Cidr.replace(/\.0\.0\/16$/, '.3.0/24')}
                value={form.ipv4Cidr}
                onChange={(e) => setForm({ ...form, ipv4Cidr: e.target.value.trim() })}
              />
            )}
          </Field>
          <Field label="IPv6" optional={edit ? undefined : t.networks.form.auto}>
            {(id) => (
              <Input
                id={id}
                mono
                disabled={locked}
                required={!!edit}
                placeholder="…::/64"
                value={form.ipv6Cidr}
                onChange={(e) => setForm({ ...form, ipv6Cidr: e.target.value.trim() })}
              />
            )}
          </Field>
        </div>
      </Dialog>
    </Card>
  );
}

function DnsTab({ network }: { network: Network }) {
  const t = useT();
  const dn = t.networks.detail.dns;
  const toast = useToast();
  const q = useList<DnsRecord>(`/networks/${network.id}/dns-records`);
  const [form, setForm] = useState({ name: '', type: 'A' as DnsRecord['type'], value: '' });
  const add = useApiMutation(() => api.post(`/networks/${network.id}/dns-records`, form), [`/networks/${network.id}`]);
  const del = useApiMutation((id: string) => api.del(`/dns-records/${id}`), [`/networks/${network.id}`]);
  return (
    <Card>
      <CardHeader title={dn.title} sub={network.dnsZone} />
      <div className={L.cardBody} style={{ paddingBottom: 8 }}>
        <Callout icon="dns">
          <span>{dn.auto}</span>
        </Callout>
      </div>
      {q.data && q.data.items.length === 0 ? (
        <EmptyState art={false} title={dn.empty} />
      ) : (
        <div className={L.tableWrap}>
          <table className={L.table}>
            <thead>
              <tr>
                <th>{t.common.name}</th>
                <th>{dn.type}</th>
                <th>{dn.value}</th>
                <th aria-label={t.common.actions} />
              </tr>
            </thead>
            <tbody>
              {q.data?.items.map((r) => (
                <tr key={r.id}>
                  <td>
                    <span className="mono">{r.name}</span>
                    <span className={`${L.muted} mono ${L.hideSm}`}>.{network.dnsZone}</span>
                  </td>
                  <td>
                    <Badge tone="outline">{r.type}</Badge>
                  </td>
                  <td>
                    <AddressChip value={r.value} />
                  </td>
                  <td>
                    <div className={L.rowActions}>
                      <Button size="sm" variant="ghost" iconOnly icon="trash" onClick={() => del.mutate(r.id, { onError: (e) => toast.error(t.common.actionFailed, e) })}>
                        {t.common.delete}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form
        className={s.dnsForm}
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate(undefined, {
            onSuccess: () => setForm({ name: '', type: form.type, value: '' }),
            onError: (err) => toast.error(t.common.actionFailed, err),
          });
        }}
      >
        <Field label={t.common.name}>{(id) => <Input id={id} mono placeholder="files" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
        <Field label={dn.type}>
          {(id) => (
            <Select id={id} value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as DnsRecord['type'] })}>
              <option>A</option>
              <option>AAAA</option>
              <option>CNAME</option>
            </Select>
          )}
        </Field>
        <Field label={dn.value}>
          {(id) => (
            <Input id={id} mono placeholder={form.type === 'CNAME' ? `nas.${network.dnsZone}` : form.type === 'A' ? '192.168.1.30' : 'fd00::30'} value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
          )}
        </Field>
        <Button type="submit" icon="plus" loading={add.isPending} disabled={!form.name || !form.value}>
          {dn.add}
        </Button>
      </form>
    </Card>
  );
}

function SettingsTab({ network }: { network: Network }) {
  const t = useT();
  const st = t.networks.detail.settings;
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [draft, setDraft] = useState<NetworkDraft>(() => draftFrom(network));
  const save = useApiMutation(() => api.patch(`/networks/${network.id}`, draftToBody(draft, false)), ['/networks', '/overview']);
  const del = useApiMutation(() => api.del(`/networks/${network.id}`), ['/networks', '/overview']);
  return (
    <>
      <Card>
        <CardHeader title={st.title} />
        <form
          className={L.cardBody}
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate(undefined, { onSuccess: () => toast.ok(t.common.saved), onError: (err) => toast.error(t.common.actionFailed, err) });
          }}
        >
          <div className={s.formStack}>
            <NetworkForm draft={draft} onChange={setDraft} isNew={false} />
            <div className={s.formActions}>
              <Button type="submit" variant="primary" loading={save.isPending}>
                {t.common.saveChanges}
              </Button>
            </div>
          </div>
        </form>
      </Card>
      <Card className={s.danger}>
        <div className={L.cardBody}>
          <div className={s.dangerRow}>
            <div className={L.stack}>
              <strong>{st.danger}</strong>
              <span className={L.secondary}>{st.dangerText}</span>
            </div>
            <Button
              variant="dangerGhost"
              icon="trash"
              onClick={async () => {
                if (!(await confirm({ title: st.deleteTitle(network.name), message: st.deleteText, danger: true, typeToConfirm: network.slug, confirmLabel: t.common.delete }))) return;
                del.mutate(undefined, {
                  onSuccess: () => {
                    toast.ok(t.common.deleted);
                    navigate('/networks');
                  },
                  onError: (e) => toast.error(t.common.actionFailed, e),
                });
              }}
            >
              {st.danger}
            </Button>
          </div>
        </div>
      </Card>
    </>
  );
}

export function NetworkDetailPage() {
  const { id = '' } = useParams();
  const t = useT();
  const dt = t.networks.detail;
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'segments';
  const q = useApi<Network>(`/networks/${id}`);
  const peers = useList<Peer>('/peers', { networkId: id });
  const n = q.data;
  const netMap = new Map(n ? [[n.id, n]] : []);

  if (q.isError && q.error instanceof ApiError && q.error.status === 404) return <NotFound />;
  return (
    <Page>
      <PageHeader
        crumbs={[{ label: t.shell.nav.networks, to: '/networks' }]}
        title={n ? n.name : <Skeleton w={160} h={24} />}
        titleTransition="page-title"
        titleExtra={n && <span className={s.headStripe} style={{ '--c': netColor(n.color) } as CSSProperties} />}
        subtitle={n?.description}
      />
      {n && (
        <div className={s.facts}>
          <div className={s.fact}>
            <span className={s.factLabel}>IPv4</span>
            <AddressChip value={n.ipv4Cidr} />
          </div>
          <div className={s.fact}>
            <span className={s.factLabel}>IPv6</span>
            <AddressChip value={n.ipv6Cidr} />
          </div>
          <div className={s.fact}>
            <span className={s.factLabel}>{dt.gateway}</span>
            <span className={L.chips}>
              <AddressChip value={n.gatewayIpv4} />
              <AddressChip value={n.gatewayIpv6} dim />
            </span>
          </div>
          <div className={s.fact}>
            <span className={s.factLabel}>{dt.zone}</span>
            <AddressChip value={n.dnsZone} />
          </div>
          <div className={s.fact}>
            <span className={s.factLabel}>{t.networks.form.ttl}</span>
            <span>{formatDuration(n.deviceSessionTtlSeconds)}</span>
          </div>
        </div>
      )}
      <Tabs
        label={n?.name ?? ''}
        value={tab}
        onChange={(v) => setParams({ tab: v }, { replace: true })}
        tabs={[
          { value: 'segments', label: dt.tabs.segments },
          { value: 'peers', label: dt.tabs.peers, count: peers.data?.total },
          { value: 'dns', label: dt.tabs.dns },
          { value: 'settings', label: dt.tabs.settings },
        ]}
      />
      {n && tab === 'segments' && <SegmentsTab network={n} />}
      {n && tab === 'peers' && (
        <Card>
          {peers.data?.items.length === 0 ? (
            <EmptyState title={t.peers.machines.emptyTitle} text={t.peers.machines.emptyText} command={`sudo wrn up --key wek_…`} />
          ) : (
            <PeerTable peers={peers.data?.items ?? []} kind="mixed" networks={netMap} loading={peers.isPending} hideNetwork />
          )}
        </Card>
      )}
      {n && tab === 'dns' && <DnsTab network={n} />}
      {n && tab === 'settings' && <SettingsTab network={n} key={n.id + n.createdAt} />}
    </Page>
  );
}
