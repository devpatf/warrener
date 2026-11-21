import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../api/client';
import { useApiMutation, useList } from '../api/queries';
import type { EnrollmentKey, Segment } from '../api/types';
import { formatRelative } from '../core/format';
import { TagInput, TagList, useNetworkMap } from '../features/common';
import { useT } from '../i18n';
import { AddressChip, Badge, Command, NetworkTag, Skeleton, type Tone } from '../ui/bits';
import { Button } from '../ui/Button';
import { Dialog, useConfirm } from '../ui/Dialog';
import { Checkbox, Field, Input, Segmented, Select } from '../ui/Field';
import { Callout, Card, EmptyState, L, Page, PageHeader } from '../ui/layout';
import { useToast } from '../ui/Toast';

type KeyState = 'active' | 'expired' | 'revoked' | 'exhausted';
function keyState(k: EnrollmentKey): KeyState {
  if (k.revokedAt) return 'revoked';
  if (k.expiresAt && new Date(k.expiresAt) < new Date()) return 'expired';
  if ((!k.reusable && k.uses >= 1) || (k.maxUses && k.uses >= k.maxUses)) return 'exhausted';
  return 'active';
}
const STATE_TONE: Record<KeyState, Tone> = { active: 'ok', expired: 'neutral', revoked: 'error', exhausted: 'neutral' };
const EXPIRY: Record<string, number | null> = { '1h': 3600, '1d': 86400, '7d': 7 * 86400, '30d': 30 * 86400, '90d': 90 * 86400, never: null };

export const installCmd = () => `curl -fsSL ${location.origin}/install.sh | sh`;

export function EnrollCommands({ token, kind }: { token: string; kind: 'machine' | 'gateway' }) {
  const t = useT();
  const c = t.keys.created;
  const up =
    kind === 'gateway'
      ? `sudo wrn daemon --gateway --server ${location.origin} --key ${token} --endpoint <public-host>:51820`
      : `sudo wrn up --server ${location.origin} --key ${token}`;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Field label={`1 · ${c.install}`}>{() => <Command value={installCmd()} />}</Field>
      <Field label={`2 · ${kind === 'gateway' ? c.enrollGateway : c.enroll}`}>{() => <Command value={up} prompt="#" />}</Field>
    </div>
  );
}

function CreateKeyDialog({ open, onClose, presetKind }: { open: boolean; onClose: () => void; presetKind?: 'machine' | 'gateway' }) {
  const t = useT();
  const f = t.keys.form;
  const toast = useToast();
  const nets = useNetworkMap();
  const init = () => ({
    kind: presetKind ?? ('machine' as 'machine' | 'gateway'),
    name: '',
    networkId: '',
    segmentId: '',
    tags: [] as string[],
    reusable: false,
    maxUses: '',
    ephemeral: false,
    expiry: '7d',
  });
  const [form, setForm] = useState(init);
  const [created, setCreated] = useState<EnrollmentKey | null>(null);
  useEffect(() => {
    if (open) {
      setForm(init());
      setCreated(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (open && !form.networkId && nets.list[0] && form.kind === 'machine') setForm((x) => ({ ...x, networkId: nets.list[0].id }));
  }, [open, nets.list, form.networkId, form.kind]);
  const segs = useList<Segment>(form.networkId && form.kind === 'machine' ? `/networks/${form.networkId}/segments` : null);
  const create = useApiMutation(() => {
    const secs = EXPIRY[form.expiry];
    return api.post<EnrollmentKey>('/enrollment-keys', {
      kind: form.kind,
      name: form.name.trim(),
      ...(form.kind === 'machine'
        ? {
            networkId: form.networkId || undefined,
            segmentId: form.segmentId || undefined,
            tags: form.tags,
            ephemeral: form.ephemeral,
          }
        : {}),
      reusable: form.reusable,
      maxUses: form.reusable && form.maxUses ? Number(form.maxUses) : undefined,
      expiresAt: secs ? new Date(Date.now() + secs * 1000).toISOString() : undefined,
    });
  }, ['/enrollment-keys']);

  if (created?.token)
    return (
      <Dialog
        open={open}
        onClose={onClose}
        title={t.keys.created.title}
        width={640}
        footer={
          <Button variant="primary" icon="check" onClick={onClose}>
            {t.keys.created.done}
          </Button>
        }
      >
        <Callout tone="warn" icon="lock">
          {t.keys.created.once}
        </Callout>
        <Field label={t.keys.created.token}>{() => <Command value={created.token!} prompt="⚿" />}</Field>
        <EnrollCommands token={created.token} kind={created.kind} />
      </Dialog>
    );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={f.title}
      width={600}
      onSubmit={() =>
        create.mutate(undefined, {
          onSuccess: (k) => setCreated(k),
          onError: (e) => toast.error(t.common.actionFailed, e),
        })
      }
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button type="submit" variant="primary" loading={create.isPending} disabled={!form.name || (form.kind === 'machine' && !form.networkId)}>
            {f.submit}
          </Button>
        </>
      }
    >
      <Field label={f.kind} hint={f.kindHint[form.kind]}>
        {() => (
          <Segmented
            label={f.kind}
            value={form.kind}
            onChange={(v) => setForm({ ...form, kind: v })}
            options={[
              { value: 'machine', label: f.kinds.machine },
              { value: 'gateway', label: f.kinds.gateway },
            ]}
          />
        )}
      </Field>
      <div className={L.formGrid}>
        <Field label={f.name} className={L.full}>
          {(id) => <Input id={id} required autoFocus placeholder={f.namePlaceholder} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}
        </Field>
        {form.kind === 'machine' && (
          <>
            <Field label={f.network}>
              {(id) => (
                <Select id={id} value={form.networkId} onChange={(e) => setForm({ ...form, networkId: e.target.value, segmentId: '' })}>
                  {nets.list.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={f.segment}>
              {(id) => (
                <Select id={id} value={form.segmentId} onChange={(e) => setForm({ ...form, segmentId: e.target.value })}>
                  <option value="">{f.segmentAuto}</option>
                  {segs.data?.items
                    .filter((sg) => sg.purpose !== 'devices')
                    .map((sg) => (
                      <option key={sg.id} value={sg.id}>
                        {sg.name} · {sg.ipv4Cidr}
                      </option>
                    ))}
                </Select>
              )}
            </Field>
            <Field label={f.tags} hint={f.tagsHint} className={L.full}>
              {(id) => <TagInput id={id} value={form.tags} onChange={(tags) => setForm({ ...form, tags })} placeholder="server" />}
            </Field>
          </>
        )}
        <Field label={f.expires}>
          {(id) => (
            <Select id={id} value={form.expiry} onChange={(e) => setForm({ ...form, expiry: e.target.value })}>
              {Object.keys(EXPIRY).map((k) => (
                <option key={k} value={k}>
                  {f.expiry[k]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {form.reusable && (
          <Field label={f.maxUses} optional={f.unlimited}>
            {(id) => <Input id={id} type="number" min={1} value={form.maxUses} onChange={(e) => setForm({ ...form, maxUses: e.target.value })} />}
          </Field>
        )}
        <div className={L.full} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <Checkbox label={f.reusable} hint={f.reusableHint} checked={form.reusable} onChange={(e) => setForm({ ...form, reusable: e.target.checked })} />
          {form.kind === 'machine' && <Checkbox label={f.ephemeral} hint={f.ephemeralHint} checked={form.ephemeral} onChange={(e) => setForm({ ...form, ephemeral: e.target.checked })} />}
        </div>
      </div>
    </Dialog>
  );
}

export function KeysPage() {
  const t = useT();
  const k = t.keys;
  const toast = useToast();
  const confirm = useConfirm();
  const nets = useNetworkMap();
  const [params, setParams] = useSearchParams();
  const q = useList<EnrollmentKey>('/enrollment-keys');
  const [open, setOpen] = useState(false);
  const [presetKind, setPresetKind] = useState<'machine' | 'gateway' | undefined>();
  const [hideInactive, setHideInactive] = useState(false);
  const revoke = useApiMutation((id: string) => api.del(`/enrollment-keys/${id}`), ['/enrollment-keys']);

  useEffect(() => {
    if (params.get('new')) {
      setPresetKind(params.get('kind') === 'gateway' ? 'gateway' : undefined);
      setOpen(true);
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  const items = useMemo(() => (q.data?.items ?? []).filter((x) => !hideInactive || keyState(x) === 'active'), [q.data, hideInactive]);

  return (
    <Page wide>
      <PageHeader
        title={k.title}
        subtitle={k.subtitle}
        actions={
          <Button
            variant="primary"
            icon="plus"
            onClick={() => {
              setPresetKind(undefined);
              setOpen(true);
            }}
          >
            {k.create}
          </Button>
        }
      />
      {!q.isPending && (q.data?.items.length ?? 0) === 0 ? (
        <Card>
          <EmptyState
            title={k.emptyTitle}
            text={k.emptyText}
            command={`${installCmd()} && sudo wrn up --key wek_…`}
            actions={
              <Button variant="primary" icon="plus" onClick={() => setOpen(true)}>
                {k.create}
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          <div className={L.toolbar}>
            <Checkbox label={k.hideInactive} checked={hideInactive} onChange={(e) => setHideInactive(e.target.checked)} />
          </div>
          <Card>
            <div className={L.tableWrap}>
              <table className={L.table}>
                <thead>
                  <tr>
                    <th>{k.cols.name}</th>
                    <th className={L.hideSm}>{k.cols.key}</th>
                    <th className={L.hideMd}>{k.cols.scope}</th>
                    <th className={L.hideMd}>{k.cols.tags}</th>
                    <th className={`${L.num} ${L.hideSm}`}>{k.cols.uses}</th>
                    <th className={L.hideSm}>{k.cols.expires}</th>
                    <th>{k.cols.status}</th>
                    <th aria-label={t.common.actions} />
                  </tr>
                </thead>
                <tbody>
                  {q.isPending &&
                    [0, 1, 2].map((i) => (
                      <tr key={i}>
                        <td colSpan={8}>
                          <Skeleton h={26} />
                        </td>
                      </tr>
                    ))}
                  {items.map((x) => {
                    const st = keyState(x);
                    const n = x.networkId ? nets.map.get(x.networkId) : undefined;
                    return (
                      <tr key={x.id} data-dim={st !== 'active'}>
                        <td>
                          <div className={L.stack}>
                            <span className={L.cellTitle}>{x.name}</span>
                            <span className={L.cellSub}>
                              {t.common.kinds[x.kind]}
                              {x.reusable ? ` · ${k.form.reusable}` : ''}
                              {x.ephemeral ? ` · ${k.form.ephemeral}` : ''}
                            </span>
                          </div>
                        </td>
                        <td className={L.hideSm}>
                          <AddressChip value={`${x.prefix}…`} noCopy />
                        </td>
                        <td className={L.hideMd}>{n ? <NetworkTag name={n.name} color={n.color} /> : <span className={L.muted}>–</span>}</td>
                        <td className={L.hideMd}>
                          <TagList tags={x.tags} />
                        </td>
                        <td className={`${L.num} ${L.hideSm}`}>{k.uses(x.uses, x.reusable ? x.maxUses : 1)}</td>
                        <td className={`${L.hideSm} ${L.secondary} ${L.nowrap}`}>{x.expiresAt ? formatRelative(x.expiresAt) : k.form.expiry.never}</td>
                        <td>
                          <Badge tone={STATE_TONE[st]}>{k.status[st]}</Badge>
                        </td>
                        <td>
                          <div className={L.rowActions}>
                            {st === 'active' && (
                              <Button
                                size="sm"
                                variant="dangerGhost"
                                onClick={async () => {
                                  if (!(await confirm({ title: k.confirmRevoke(x.name), message: k.confirmRevokeText, danger: true, confirmLabel: k.revoke }))) return;
                                  revoke.mutate(x.id, { onSuccess: () => toast.ok(k.revoked(x.name)), onError: (e) => toast.error(t.common.actionFailed, e) });
                                }}
                              >
                                {k.revoke}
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
          </Card>
        </>
      )}
      <CreateKeyDialog open={open} onClose={() => setOpen(false)} presetKind={presetKind} />
    </Page>
  );
}
