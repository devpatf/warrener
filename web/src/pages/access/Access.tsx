import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router';
import { api } from '../../api/client';
import { invalidate, useList } from '../../api/queries';
import type { Policy } from '../../api/types';
import { formatCompact, formatNumber } from '../../core/format';
import { useT } from '../../i18n';
import { Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Switch } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { Callout, Card, EmptyState, Page, PageHeader, Tabs } from '../../ui/layout';
import { useToast } from '../../ui/Toast';
import { SelectorChip, ServiceChip, useLookup } from './selectors';
import { PolicyTester } from './PolicyTester';
import s from './access.module.css';

function PolicyList() {
  const t = useT();
  const a = t.access;
  const navigate = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  const q = useList<Policy>('/policies');
  const lookup = useLookup();
  const items = q.data?.items ?? [];

  const toggle = async (p: Policy) => {
    try {
      await api.patch(`/policies/${p.id}`, { enabled: !p.enabled });
      toast.ok(p.enabled ? a.disabledToast(p.name) : a.enabledToast(p.name));
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    } finally {
      void invalidate(qc, '/policies');
    }
  };

  if (!q.isPending && items.length === 0)
    return (
      <Card>
        <EmptyState
          title={a.emptyTitle}
          text={a.emptyText}
          command="wrn policy apply -f policies.yaml"
          actions={
            <Button variant="primary" icon="plus" onClick={() => navigate('/access/new')}>
              {a.create}
            </Button>
          }
        />
      </Card>
    );

  return (
    <>
      <Callout icon="shieldCheck">{a.defaultDeny}</Callout>
      <Card>
        <div className={s.listHead}>
          <span style={{ width: 30 }} />
          <span>{t.common.name}</span>
          <span>
            {a.editor.sources} → {a.editor.destinations} · {a.editor.services}
          </span>
          <span title={a.hitsHint}>{a.hits}</span>
        </div>
        <div className={s.list}>
          {q.isPending &&
            [0, 1, 2, 3].map((i) => (
              <div key={i} className={s.row}>
                <Skeleton w={30} h={18} r={9} />
                <Skeleton w={120} />
                <Skeleton w="70%" h={22} />
                <Skeleton w={50} />
              </div>
            ))}
          {items.map((p) => (
            <div
              key={p.id}
              className={s.row}
              data-disabled={!p.enabled}
              role="link"
              tabIndex={0}
              onClick={() => navigate(`/access/${p.id}`, { viewTransition: true })}
              onKeyDown={(e) => e.key === 'Enter' && navigate(`/access/${p.id}`)}
            >
              <span onClick={(e) => e.stopPropagation()} style={{ display: 'flex' }}>
                <Switch label={a.toggle(p.name)} checked={p.enabled} onChange={() => void toggle(p)} />
              </span>
              <div>
                <div className={s.polName}>{p.name}</div>
                {p.description && <div className={s.polDesc}>{p.description}</div>}
              </div>
              <div className={s.rule}>
                {p.sources.map((x, i) => (
                  <SelectorChip key={i} sel={x} lookup={lookup} />
                ))}
                <span className={s.arrow}>
                  <Icon name="arrowRight" size={14} />
                </span>
                {p.destinations.map((x, i) => (
                  <SelectorChip key={i} sel={x} lookup={lookup} />
                ))}
                <span className={s.arrow} style={{ color: 'var(--text-3)' }}>
                  :
                </span>
                {p.services.map((x, i) => (
                  <ServiceChip key={i} svc={x} />
                ))}
              </div>
              <div className={s.hits} title={p.hits != null ? `${formatNumber(p.hits)} ${a.hits}` : a.hitsHint}>
                {p.hits != null ? formatCompact(p.hits) : '–'}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </>
  );
}

export function AccessPage() {
  const t = useT();
  const a = t.access;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'tester' ? 'tester' : 'policies';
  return (
    <Page>
      <PageHeader
        title={a.title}
        subtitle={a.subtitle}
        actions={
          <Button variant="primary" icon="plus" onClick={() => navigate('/access/new', { viewTransition: true })}>
            {a.create}
          </Button>
        }
      />
      <Tabs
        label={a.title}
        value={tab}
        onChange={(v) => setParams(v === 'policies' ? {} : { tab: v }, { replace: true })}
        tabs={[
          { value: 'policies', label: a.tabs.policies },
          { value: 'tester', label: a.tabs.tester },
        ]}
      />
      {tab === 'policies' ? <PolicyList /> : <PolicyTester />}
    </Page>
  );
}
