import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, ApiError } from '../../api/client';
import { useApi, useApiMutation } from '../../api/queries';
import type { Policy, PolicyInput, Selector, SelectorType, Service } from '../../api/types';
import { formatDateTime, formatNumber } from '../../core/format';
import { useT } from '../../i18n';
import { CopyButton, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { useConfirm } from '../../ui/Dialog';
import { Checkbox, Field, Input } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { Card, CardHeader, L, Page, PageHeader } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import { NotFound } from '../NotFound';
import { SelectorChip, SelectorPicker, ServiceChip, ServicePicker, useLookup } from './selectors';
import s from './access.module.css';

const SRC_TYPES: SelectorType[] = ['group', 'user', 'tag', 'peer', 'segment', 'network', 'route', 'cidr', 'any'];
const DST_TYPES: SelectorType[] = ['tag', 'peer', 'segment', 'network', 'route', 'cidr', 'group', 'user', 'any', 'internet'];

const empty: PolicyInput = { name: '', description: '', enabled: true, sources: [], destinations: [], services: [] };

function Connector({ on }: { on: boolean }) {
  return (
    <div className={s.connector} aria-hidden>
      <svg className={s.flowSvg} viewBox="0 0 64 100" preserveAspectRatio="none">
        <path className={s.tunnelIdle} d="M0 50 C 22 30, 42 70, 64 50" vectorEffect="non-scaling-stroke" />
        <path className={s.tunnel} data-on={on} d="M0 50 C 22 30, 42 70, 64 50" pathLength={1} style={{ ['--len' as string]: 1 }} vectorEffect="non-scaling-stroke" />
      </svg>
      <span
        style={{
          position: 'relative',
          zIndex: 1,
          width: 22,
          height: 22,
          borderRadius: '50%',
          display: 'grid',
          placeItems: 'center',
          background: 'var(--surface)',
          border: `1.5px solid ${on ? 'var(--signal)' : 'var(--line-strong)'}`,
          color: on ? 'var(--signal)' : 'var(--text-3)',
          transition: 'border-color 200ms, color 200ms',
        }}
      >
        <Icon name="chevronRight" size={12} strokeWidth={2.2} />
      </span>
    </div>
  );
}

export function PolicyEditorPage() {
  const { id } = useParams();
  const isNew = !id;
  const t = useT();
  const e = t.access.editor;
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const lookup = useLookup();
  const q = useApi<Policy>(id ? `/policies/${id}` : null);
  const [draft, setDraft] = useState<PolicyInput>(empty);

  useEffect(() => {
    if (q.data) {
      const { name, description, enabled, sources, destinations, services } = q.data;
      setDraft({ name, description: description ?? '', enabled, sources, destinations, services });
    }
  }, [q.data]);

  const save = useApiMutation(
    (body: PolicyInput) => (isNew ? api.post<Policy>('/policies', body) : api.patch<Policy>(`/policies/${id}`, body)),
    ['/policies', '/overview'],
  );
  const del = useApiMutation(() => api.del(`/policies/${id}`), ['/policies', '/overview']);

  if (q.isError && q.error instanceof ApiError && q.error.status === 404) return <NotFound />;

  const set = <K extends keyof PolicyInput>(k: K, v: PolicyInput[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const addSel = (k: 'sources' | 'destinations') => (sel: Selector) => {
    const list = draft[k];
    // 'any' covers every peer and route but not the internet, so the two can stand together.
    if (sel.type === 'any') return set(k, [...list.filter((x) => x.type === 'internet'), sel]);
    if (list.some((x) => JSON.stringify(x) === JSON.stringify(sel))) return;
    set(k, [...list.filter((x) => x.type !== 'any' || sel.type === 'internet'), sel]);
  };
  const addSvc = (svc: Service) => {
    if (svc.protocol === 'any') return set('services', [svc]);
    if (draft.services.some((x) => JSON.stringify(x) === JSON.stringify(svc))) return;
    set('services', [...draft.services.filter((x) => x.protocol !== 'any'), svc]);
  };
  const hasSrc = draft.sources.length > 0;
  const hasDst = draft.destinations.length > 0;
  const hasSvc = draft.services.length > 0;
  const complete = hasSrc && hasDst && hasSvc;
  const nameOk = /^[a-z0-9][a-z0-9-]{0,62}$/.test(draft.name);
  const body: PolicyInput = { ...draft, description: draft.description?.trim() || undefined };

  const submit = () =>
    save.mutate(body, {
      onSuccess: (p) => {
        toast.ok(isNew ? e.created : e.saved);
        if (isNew) navigate(`/access/${p.id}`, { replace: true });
      },
      onError: (err) => toast.error(t.common.actionFailed, err),
    });

  const loading = !isNew && q.isPending;
  return (
    <Page>
      <PageHeader
        crumbs={[{ label: t.access.title, to: '/access' }]}
        title={isNew ? e.newTitle : loading ? <Skeleton w={180} h={24} /> : q.data?.name}
        subtitle={
          !isNew && q.data ? (
            <>
              {t.common.updated} {formatDateTime(q.data.updatedAt)}
              {q.data.hits != null && ` · ${formatNumber(q.data.hits)} ${t.access.hits}`}
            </>
          ) : undefined
        }
        actions={
          !isNew && (
            <Button
              variant="dangerGhost"
              icon="trash"
              onClick={async () => {
                if (!(await confirm({ title: e.deleteTitle(draft.name), message: e.deleteText, danger: true, confirmLabel: t.common.delete }))) return;
                del.mutate(undefined, {
                  onSuccess: () => {
                    toast.ok(e.deleted);
                    navigate('/access');
                  },
                  onError: (err) => toast.error(t.common.actionFailed, err),
                });
              }}
            >
              {e.delete}
            </Button>
          )
        }
      />

      <form
        className={s.editor}
        onSubmit={(ev) => {
          ev.preventDefault();
          if (complete && nameOk) submit();
        }}
      >
        <Card>
          <div className={L.cardBody}>
            <div className={L.formGrid}>
              <Field label={e.name} hint={e.nameHint} error={draft.name && !nameOk ? e.nameHint : undefined}>
                {(fid, d) => (
                  <Input id={fid} mono required autoFocus={isNew} aria-describedby={d} aria-invalid={!!draft.name && !nameOk} value={draft.name} onChange={(ev) => set('name', ev.target.value.toLowerCase())} />
                )}
              </Field>
              <Field label={e.description} optional={t.common.optional}>
                {(fid) => <Input id={fid} value={draft.description ?? ''} onChange={(ev) => set('description', ev.target.value)} />}
              </Field>
              <div className={L.full}>
                <Checkbox label={e.enabled} checked={draft.enabled} onChange={(ev) => set('enabled', ev.target.checked)} />
              </div>
            </div>
          </div>
        </Card>

        <div className={s.flow}>
          <div className={s.col} data-filled={hasSrc}>
            <div className={s.colHead}>
              <span className={s.colTitle}>{e.sources}</span>
              <span className={s.colHint}>{e.sourcesHint}</span>
            </div>
            <div className={s.colChips}>
              {draft.sources.map((x, i) => (
                <SelectorChip key={i} sel={x} lookup={lookup} onRemove={() => set('sources', draft.sources.filter((_, j) => j !== i))} />
              ))}
            </div>
            <SelectorPicker lookup={lookup} allowed={SRC_TYPES} onAdd={addSel('sources')} />
          </div>
          <Connector on={hasSrc && hasDst} />
          <div className={s.col} data-filled={hasDst}>
            <div className={s.colHead}>
              <span className={s.colTitle}>{e.destinations}</span>
              <span className={s.colHint}>{e.destinationsHint}</span>
            </div>
            <div className={s.colChips}>
              {draft.destinations.map((x, i) => (
                <SelectorChip key={i} sel={x} lookup={lookup} onRemove={() => set('destinations', draft.destinations.filter((_, j) => j !== i))} />
              ))}
            </div>
            <SelectorPicker lookup={lookup} allowed={DST_TYPES} onAdd={addSel('destinations')} />
          </div>
          <Connector on={complete} />
          <div className={s.col} data-filled={hasSvc}>
            <div className={s.colHead}>
              <span className={s.colTitle}>{e.services}</span>
              <span className={s.colHint}>{e.servicesHint}</span>
            </div>
            <div className={s.colChips}>
              {draft.services.map((x, i) => (
                <ServiceChip key={i} svc={x} onRemove={() => set('services', draft.services.filter((_, j) => j !== i))} />
              ))}
            </div>
            <ServicePicker onAdd={addSvc} />
          </div>
        </div>

        <Card>
          <CardHeader title={e.readable} />
          <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {complete ? (
              <div className={s.readable}>
                {draft.sources.map((x, i) => (
                  <SelectorChip key={i} sel={x} lookup={lookup} />
                ))}
                <span>{e.to}</span>
                {draft.destinations.map((x, i) => (
                  <SelectorChip key={i} sel={x} lookup={lookup} />
                ))}
                <span>{e.on}</span>
                {draft.services.map((x, i) => (
                  <ServiceChip key={i} svc={x} />
                ))}
                <span>{draft.enabled ? '' : `(${t.common.disabled})`}</span>
              </div>
            ) : (
              <span className={L.muted}>{e.incomplete}</span>
            )}
            <details className={s.asCode}>
              <summary>
                <span>
                  {e.asCode} · {e.asCodeHint} <code>wrn policy apply -f</code>
                </span>
                <CopyButton value={JSON.stringify(body, null, 2)} />
              </summary>
              <pre className={s.code}>{JSON.stringify(body, null, 2)}</pre>
            </details>
          </div>
        </Card>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <Button onClick={() => navigate('/access')}>{t.common.cancel}</Button>
          <Button type="submit" variant="primary" disabled={!complete || !nameOk} loading={save.isPending}>
            {isNew ? e.create : e.save}
          </Button>
        </div>
      </form>
    </Page>
  );
}
