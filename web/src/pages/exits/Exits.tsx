import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { invalidate, useList } from '../../api/queries';
import type { ExitNode, ExitProfile, ExitProfileInput, ExitRule, Service } from '../../api/types';
import { useNetworkMap } from '../../features/common';
import { useT } from '../../i18n';
import { Badge, NetworkTag, Skeleton, StatusDot } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Dialog, useConfirm } from '../../ui/Dialog';
import { Field, Input, Select } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { Callout, Card, CardHeader, EmptyState, L, Page, PageHeader } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import { ServiceChip, ServicePicker } from '../access/selectors';
import s from './exits.module.css';

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,99}$/;
const statusTone = { pending: 'warn', approved: 'ok', rejected: 'error', disabled: 'neutral' } as const;

/** Adds a service to a rule's list the way the policy editor does: 'any' swallows the rest. */
function addService(list: Service[], svc: Service): Service[] {
  if (svc.protocol === 'any') return [svc];
  if (list.some((x) => JSON.stringify(x) === JSON.stringify(svc))) return list;
  return [...list.filter((x) => x.protocol !== 'any'), svc];
}

export function ExitsPage() {
  const t = useT();
  const x = t.exits;
  const q = useList<ExitNode>('/exit-nodes');
  const profiles = useList<ExitProfile>('/exit-profiles');
  const nodes = q.data?.items ?? [];
  const pending = nodes.filter((n) => n.status === 'pending').length;
  const [editing, setEditing] = useState<ExitProfile | 'new' | null>(null);

  return (
    <Page>
      <PageHeader title={x.title} subtitle={x.subtitle} />
      <Callout icon="globe">{x.explain}</Callout>

      <Card>
        <CardHeader title={x.nodes} icon="globe" sub={pending > 0 ? x.pendingCallout(pending) : undefined} />
        {q.isPending ? (
          <div className={L.cardBody}>
            <Skeleton h={72} r={10} />
          </div>
        ) : nodes.length === 0 ? (
          <EmptyState art={false} title={x.emptyNodes} command="sudo wrn up --advertise-exit --exit-egress <iface>" />
        ) : (
          <NodeTable nodes={nodes} />
        )}
      </Card>

      <Card>
        <CardHeader
          title={x.profiles}
          icon="layers"
          actions={
            <Button size="sm" variant="primary" icon="plus" onClick={() => setEditing('new')}>
              {x.profile.create}
            </Button>
          }
        />
        {profiles.isPending ? (
          <div className={L.cardBody}>
            <Skeleton h={72} r={10} />
          </div>
        ) : (profiles.data?.items ?? []).length === 0 ? (
          <EmptyState art={false} title={x.profile.emptyTitle} text={x.profile.emptyText} />
        ) : (
          <div className={s.profileList}>
            {(profiles.data?.items ?? []).map((p) => (
              <ProfileCard key={p.id} profile={p} nodes={nodes} onEdit={() => setEditing(p)} />
            ))}
          </div>
        )}
      </Card>

      {editing && <ProfileDialog profile={editing === 'new' ? null : editing} nodes={nodes} onClose={() => setEditing(null)} />}
    </Page>
  );
}

function NodeTable({ nodes }: { nodes: ExitNode[] }) {
  const t = useT();
  const x = t.exits;
  const nets = useNetworkMap();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();

  const act = async (n: ExitNode, action: 'approve' | 'reject' | 'disable') => {
    if (action === 'reject' && !(await confirm({ title: x.confirmReject(n.peerName), message: x.confirmRejectText, confirmLabel: x.reject, danger: true }))) return;
    try {
      await api.post(`/exit-nodes/${n.id}/${action}`);
      toast.ok(action === 'approve' ? x.approvedToast(n.peerName) : action === 'reject' ? x.rejectedToast(n.peerName) : x.disabledToast(n.peerName));
      void invalidate(qc, '/exit-nodes', '/exit-profiles');
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    }
  };

  return (
    <div className={L.tableWrap}>
      <table className={L.table}>
        <thead>
          <tr>
            <th>{x.cols.node}</th>
            <th className={L.hideMd}>{x.cols.network}</th>
            <th>{x.cols.egress}</th>
            <th>{x.cols.status}</th>
            <th className={L.hideSm}>{x.cols.slot}</th>
            <th className={L.hideSm}>{x.cols.profiles}</th>
            <th aria-label={t.common.actions} />
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => {
            const net = nets.map.get(n.networkId);
            const egressState = n.egressUp == null ? 'idle' : n.egressUp ? 'online' : 'error';
            const egressLabel = n.egressUp == null ? x.egressUnknown : n.egressUp ? x.egressUp : x.egressDown;
            return (
              <tr key={n.id} data-dim={n.status === 'rejected' || n.status === 'disabled'}>
                <td>
                  <div className={L.stack}>
                    <span className={s.nodeName}>
                      <StatusDot state={n.online ? 'online' : 'offline'} label={n.online ? x.online : x.offline} />
                      {n.peerName}
                    </span>
                    <DescriptionInput node={n} />
                  </div>
                </td>
                <td className={L.hideMd}>{net && <NetworkTag name={net.name} color={net.color} />}</td>
                <td className={L.nowrap}>
                  <span className={s.egress} title={egressLabel}>
                    <StatusDot state={egressState} label={egressLabel} />
                    {n.egress ? <code>{n.egress}</code> : <span className={L.muted}>{x.anyEgress}</span>}
                  </span>
                </td>
                <td>
                  <Badge tone={statusTone[n.status]}>{x.status[n.status]}</Badge>
                </td>
                <td className={`${L.hideSm} ${L.num}`}>{n.slot}</td>
                <td className={`${L.hideSm} ${L.secondary} ${L.nowrap}`}>{x.profileCount(n.profileCount)}</td>
                <td>
                  <div className={L.rowActions}>
                    {n.status === 'pending' && (
                      <>
                        <Button size="sm" variant="ghost" icon="x" onClick={() => void act(n, 'reject')}>
                          {x.reject}
                        </Button>
                        <Button size="sm" variant="primary" icon="check" onClick={() => void act(n, 'approve')}>
                          {x.approve}
                        </Button>
                      </>
                    )}
                    {n.status === 'approved' && (
                      <Button size="sm" variant="ghost" icon="pause" onClick={() => void act(n, 'disable')}>
                        {x.disable}
                      </Button>
                    )}
                    {(n.status === 'disabled' || n.status === 'rejected') && (
                      <Button size="sm" variant="ghost" icon="check" onClick={() => void act(n, 'approve')}>
                        {x.enable}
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
}

/** Inline description: saved on Enter or when leaving the field. */
function DescriptionInput({ node }: { node: ExitNode }) {
  const t = useT();
  const qc = useQueryClient();
  const toast = useToast();
  const [value, setValue] = useState(node.description ?? '');
  useEffect(() => setValue(node.description ?? ''), [node.description]);
  const save = async () => {
    if (value.trim() === (node.description ?? '')) return;
    try {
      await api.patch(`/exit-nodes/${node.id}`, { description: value.trim() });
      toast.ok(t.exits.descriptionSaved);
      void invalidate(qc, '/exit-nodes');
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    }
  };
  return (
    <input
      className={s.descInput}
      value={value}
      placeholder={t.exits.descriptionPlaceholder}
      aria-label={t.exits.cols.description}
      maxLength={500}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void save()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') setValue(node.description ?? '');
      }}
    />
  );
}

function ProfileCard({ profile, nodes, onEdit }: { profile: ExitProfile; nodes: ExitNode[]; onEdit: () => void }) {
  const t = useT();
  const p = t.exits.profile;
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const nodeName = (id: string | null) => (id ? (nodes.find((n) => n.id === id)?.peerName ?? p.unknownNode) : null);
  const remove = async () => {
    if (!(await confirm({ title: p.deleteTitle(profile.name), message: p.deleteText, danger: true, confirmLabel: t.common.delete }))) return;
    try {
      await api.del(`/exit-profiles/${profile.id}`);
      toast.ok(p.deleted);
      void invalidate(qc, '/exit-profiles', '/exit-nodes');
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    }
  };
  return (
    <article className={s.profile}>
      <div className={s.profileHead}>
        <div>
          <div className={s.profileName}>{profile.name}</div>
          {profile.description && <div className={L.cellSub}>{profile.description}</div>}
        </div>
        <div className={L.rowActions}>
          <span className={`${L.secondary} ${L.nowrap}`}>{p.selectedBy(profile.selectedBy)}</span>
          <Button size="sm" variant="ghost" icon="edit" onClick={onEdit}>
            {p.edit}
          </Button>
          <Button size="sm" variant="dangerGhost" icon="trash" iconOnly onClick={() => void remove()}>
            {t.common.delete}
          </Button>
        </div>
      </div>
      <ol className={s.ruleSummary}>
        {profile.rules.map((r, i) => (
          <li key={i}>
            <span className={s.chips}>
              {r.services.map((svc, j) => (
                <ServiceChip key={j} svc={svc} />
              ))}
            </span>
            <Icon name="arrowRight" size={14} />
            <span className={s.way} data-exit={!!r.exitId}>
              {r.exitId ? p.exitNode(nodeName(r.exitId)!) : p.gatewayUplink}
            </span>
          </li>
        ))}
        <li className={L.muted}>{p.rest}</li>
      </ol>
      <div className={s.dnsLine}>
        <Icon name="dns" size={14} />
        {profile.dnsExitId ? p.dnsExit(nodeName(profile.dnsExitId)!) : p.dnsGateway}
      </div>
    </article>
  );
}

function ProfileDialog({ profile, nodes, onClose }: { profile: ExitProfile | null; nodes: ExitNode[]; onClose: () => void }) {
  const t = useT();
  const p = t.exits.profile;
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(profile?.name ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [rules, setRules] = useState<ExitRule[]>(profile?.rules ?? [{ services: [], exitId: null }]);
  const [dnsExitId, setDnsExitId] = useState<string>(profile?.dnsExitId ?? '');
  const [busy, setBusy] = useState(false);
  // Rejected nodes cannot carry traffic; keep a node already used by the profile in the list so it stays visible.
  const usable = nodes.filter((n) => n.status !== 'rejected' || rules.some((r) => r.exitId === n.id) || n.id === dnsExitId);
  const nodeLabel = (n: ExitNode) => (n.status === 'approved' ? p.exitNode(n.peerName) : `${p.exitNode(n.peerName)} · ${t.exits.status[n.status]}`);

  const nameOk = PROFILE_NAME.test(name);
  const rulesOk = rules.length > 0 && rules.length <= 32 && rules.every((r) => r.services.length > 0);
  const setRule = (i: number, patch: Partial<ExitRule>) => setRules((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i: number, d: -1 | 1) =>
    setRules((rs) => {
      const out = [...rs];
      [out[i], out[i + d]] = [out[i + d], out[i]];
      return out;
    });

  const submit = async () => {
    if (!nameOk || !rulesOk) return;
    setBusy(true);
    const body: ExitProfileInput = { name: name.trim(), description: description.trim() || undefined, rules, dnsExitId: dnsExitId || null };
    try {
      if (profile) await api.patch(`/exit-profiles/${profile.id}`, { ...body, description: description.trim() });
      else await api.post('/exit-profiles', body);
      toast.ok(profile ? p.saved : p.created);
      void invalidate(qc, '/exit-profiles', '/exit-nodes');
      onClose();
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      width={720}
      title={profile ? p.editTitle(profile.name) : p.newTitle}
      onSubmit={() => void submit()}
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!nameOk || !rulesOk}>
            {profile ? t.common.save : p.create}
          </Button>
        </>
      }
    >
      <div className={s.form}>
        <div className={L.formGrid}>
          <Field label={p.name} hint={p.nameHint} error={name && !nameOk ? p.nameHint : undefined}>
            {(fid, d) => <Input id={fid} autoFocus required aria-describedby={d} aria-invalid={!!name && !nameOk} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field label={p.description} optional={t.common.optional}>
            {(fid) => <Input id={fid} value={description} maxLength={1000} onChange={(e) => setDescription(e.target.value)} />}
          </Field>
        </div>

        <div className={s.rulesHead}>
          <span className={s.rulesTitle}>{p.rules}</span>
          <span className={L.muted}>{p.rulesHint}</span>
        </div>
        <ol className={s.ruleList}>
          {rules.map((r, i) => (
            <li key={i} className={s.rule}>
              <span className={s.ruleNo}>{i + 1}</span>
              <div className={s.ruleServices}>
                {r.services.map((svc, j) => (
                  <ServiceChip key={j} svc={svc} onRemove={() => setRule(i, { services: r.services.filter((_, k) => k !== j) })} />
                ))}
                <ServicePicker onAdd={(svc) => setRule(i, { services: addService(r.services, svc) })} />
              </div>
              <Icon name="arrowRight" size={14} />
              <Select inputSize="sm" value={r.exitId ?? ''} onChange={(e) => setRule(i, { exitId: e.target.value || null })} aria-label={p.exit}>
                <option value="">{p.gatewayUplink}</option>
                {usable.map((n) => (
                  <option key={n.id} value={n.id}>
                    {nodeLabel(n)}
                  </option>
                ))}
              </Select>
              <div className={s.ruleBtns}>
                <Button size="sm" variant="ghost" onClick={() => move(i, -1)} disabled={i === 0} aria-label={p.moveUp}>
                  ↑
                </Button>
                <Button size="sm" variant="ghost" onClick={() => move(i, 1)} disabled={i === rules.length - 1} aria-label={p.moveDown}>
                  ↓
                </Button>
                <Button size="sm" variant="dangerGhost" icon="x" iconOnly onClick={() => setRules((rs) => rs.filter((_, j) => j !== i))}>
                  {p.removeRule}
                </Button>
              </div>
            </li>
          ))}
          <li className={`${s.rule} ${s.restRule}`}>
            <span className={s.ruleNo}>·</span>
            <span className={L.muted}>{p.rest}</span>
          </li>
        </ol>
        <div>
          <Button size="sm" variant="ghost" icon="plus" onClick={() => setRules((rs) => [...rs, { services: [], exitId: null }])} disabled={rules.length >= 32}>
            {p.addRule}
          </Button>
        </div>
        {!rulesOk && <div className={L.muted}>{p.needRule}</div>}

        <Field label={p.dns} hint={p.dnsHint}>
          {(fid, d) => (
            <Select id={fid} aria-describedby={d} value={dnsExitId} onChange={(e) => setDnsExitId(e.target.value)}>
              <option value="">{p.dnsGateway}</option>
              {usable.map((n) => (
                <option key={n.id} value={n.id}>
                  {p.dnsExit(n.peerName)}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
    </Dialog>
  );
}
