import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '../api/client';
import { useApiMutation, useList } from '../api/queries';
import type { Gateway } from '../api/types';
import { formatDateTime } from '../core/format';
import { Ago } from '../features/common';
import { useT } from '../i18n';
import { AddressChip, Badge, Skeleton, StatusDot } from '../ui/bits';
import { Button } from '../ui/Button';
import { Dialog, useConfirm } from '../ui/Dialog';
import { Field, Input } from '../ui/Field';
import { Callout, Card, CardHeader, EmptyState, L, Page, PageHeader } from '../ui/layout';
import { useToast } from '../ui/Toast';

export function GatewaysPage() {
  const t = useT();
  const g = t.gateways;
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const q = useList<Gateway>('/gateways', undefined, { refetchInterval: 15_000 });
  const [edit, setEdit] = useState<Gateway | null>(null);
  const [form, setForm] = useState({ name: '', endpoint: '' });
  const save = useApiMutation(() => api.patch(`/gateways/${edit!.id}`, form), ['/gateways', '/overview']);
  const del = useApiMutation((id: string) => api.del(`/gateways/${id}`), ['/gateways', '/overview']);
  const items = q.data?.items ?? [];

  return (
    <Page>
      <PageHeader title={g.title} subtitle={g.subtitle} />
      {q.isPending && <Skeleton h={220} r={10} />}
      {!q.isPending && items.length === 0 && (
        <Card>
          <EmptyState
            title={g.emptyTitle}
            text={g.emptyText}
            command={`sudo wrn daemon --gateway --server ${location.origin} --key wgk_… --endpoint <public-host>:51820`}
            actions={
              <Button variant="primary" icon="key" onClick={() => navigate('/keys?new=1&kind=gateway')}>
                {g.createKey}
              </Button>
            }
          />
        </Card>
      )}
      {items.map((gw) => {
        const synced = gw.appliedRevision === gw.currentRevision;
        return (
          <Card key={gw.id}>
            <CardHeader
              title={
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                  <StatusDot state={gw.online ? 'online' : 'error'} />
                  {gw.name}
                  <Badge tone={gw.online ? 'ok' : 'error'}>{gw.online ? g.online : g.offline}</Badge>
                </span>
              }
              actions={
                <>
                  <Button
                    size="sm"
                    icon="edit"
                    onClick={() => {
                      setForm({ name: gw.name, endpoint: gw.endpoint });
                      setEdit(gw);
                    }}
                  >
                    {g.edit}
                  </Button>
                  <Button
                    size="sm"
                    variant="dangerGhost"
                    icon="trash"
                    onClick={async () => {
                      if (!(await confirm({ title: g.confirmDelete(gw.name), message: g.confirmDeleteText, danger: true, typeToConfirm: gw.name, confirmLabel: g.delete }))) return;
                      del.mutate(gw.id, { onSuccess: () => toast.ok(t.common.deleted), onError: (e) => toast.error(t.common.actionFailed, e) });
                    }}
                  >
                    {g.delete}
                  </Button>
                </>
              }
            />
            <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {gw.lastError && (
                <Callout tone="error" icon="alert">
                  <strong>{g.lastError}</strong>
                  <code style={{ whiteSpace: 'pre-wrap' }}>{gw.lastError}</code>
                </Callout>
              )}
              <dl className={L.dl}>
                <dt>{g.endpoint}</dt>
                <dd>
                  <AddressChip value={gw.endpoint} />
                </dd>
                <dt>{g.listenPort}</dt>
                <dd className="mono">UDP {gw.listenPort}</dd>
                <dt>{g.publicKey}</dt>
                <dd>{gw.publicKey ? <AddressChip value={gw.publicKey} short /> : '–'}</dd>
                <dt>{g.revision}</dt>
                <dd>
                  <Badge tone={synced ? 'ok' : 'warn'}>{synced ? g.inSync(gw.currentRevision) : g.behind(gw.appliedRevision, gw.currentRevision)}</Badge>
                </dd>
                <dt>{g.version}</dt>
                <dd className="mono">{gw.version ?? '–'}</dd>
                <dt>{g.lastSeen}</dt>
                <dd>
                  <Ago iso={gw.lastSeenAt} />
                </dd>
                <dt>{t.common.created}</dt>
                <dd>{formatDateTime(gw.createdAt)}</dd>
              </dl>
            </div>
          </Card>
        );
      })}
      <Dialog
        open={!!edit}
        onClose={() => setEdit(null)}
        title={g.editTitle}
        width={460}
        onSubmit={() =>
          save.mutate(undefined, {
            onSuccess: () => {
              toast.ok(g.saved);
              setEdit(null);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setEdit(null)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={save.isPending}>
              {t.common.save}
            </Button>
          </>
        }
      >
        <Field label={t.common.name}>{(id) => <Input id={id} mono value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
        <Field label={g.endpoint} hint={g.editEndpointHint}>
          {(id, d) => <Input id={id} mono aria-describedby={d} value={form.endpoint} onChange={(e) => setForm({ ...form, endpoint: e.target.value })} />}
        </Field>
      </Dialog>
    </Page>
  );
}
