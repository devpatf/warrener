import { Fragment, useState } from 'react';
import { useApi } from '../api/queries';
import type { AuditEvent, ListResponse } from '../api/types';
import { formatDate, formatDateTime, formatTime } from '../core/format';
import { auditText, auditTone } from '../features/common';
import { useT } from '../i18n';
import { Badge, Skeleton } from '../ui/bits';
import { Button } from '../ui/Button';
import { Input, Select } from '../ui/Field';
import { Icon } from '../ui/Icon';
import { Card, EmptyState, L, Page, PageHeader } from '../ui/layout';

const PAGE = 50;

export function AuditPage() {
  const t = useT();
  const a = t.audit;
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);
  const q = useApi<ListResponse<AuditEvent>>('/audit', {
    action: action || undefined,
    from: from ? new Date(from + 'T00:00:00').toISOString() : undefined,
    to: to ? new Date(to + 'T23:59:59').toISOString() : undefined,
    limit,
  }, { placeholderData: (prev) => prev });
  const items = q.data?.items ?? [];

  let lastDay = '';
  return (
    <Page wide>
      <PageHeader title={a.title} subtitle={a.subtitle} />
      <div className={L.toolbar}>
        <Select value={action} onChange={(e) => { setAction(e.target.value); setLimit(PAGE); }} aria-label={a.filters.action}>
          <option value="">{a.filters.allActions}</option>
          {Object.entries(a.filters.areas).map(([k, v]) => (
            <option key={k} value={k + '.'}>
              {v}
            </option>
          ))}
        </Select>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text-3)', fontSize: 'var(--fs-sm)' }}>
          {a.filters.from}
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} style={{ width: 150 }} />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text-3)', fontSize: 'var(--fs-sm)' }}>
          {a.filters.to}
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} style={{ width: 150 }} />
        </label>
        {(action || from || to) && (
          <Button size="sm" variant="ghost" icon="x" onClick={() => { setAction(''); setFrom(''); setTo(''); }}>
            {t.common.clearFilters}
          </Button>
        )}
      </div>
      <Card>
        <div className={L.tableWrap}>
          <table className={L.table}>
            <thead>
              <tr>
                <th style={{ width: 110 }}>{a.cols.time}</th>
                <th>{a.cols.actor}</th>
                <th>{a.cols.action}</th>
                <th className={L.hideSm}>{a.cols.target}</th>
                <th className={L.hideMd}>{a.cols.ip}</th>
                <th aria-label={a.details} />
              </tr>
            </thead>
            <tbody>
              {q.isPending &&
                Array.from({ length: 10 }, (_, i) => (
                  <tr key={i}>
                    <td colSpan={6}>
                      <Skeleton h={18} />
                    </td>
                  </tr>
                ))}
              {items.map((ev) => {
                const day = new Date(ev.at).toDateString();
                const header = day !== lastDay;
                lastDay = day;
                const hasDetails = !!ev.details && Object.keys(ev.details).length > 0;
                return (
                  <Fragment key={ev.id}>
                    {header && (
                      <tr>
                        <td colSpan={6} style={{ background: 'var(--surface-2)', fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--text-3)', letterSpacing: '0.04em', paddingTop: 7, paddingBottom: 7 }}>
                          {formatDate(ev.at)}
                        </td>
                      </tr>
                    )}
                    <tr data-clickable={hasDetails} onClick={() => hasDetails && setOpen(open === ev.id ? null : ev.id)}>
                      <td className={`${L.nowrap} ${L.secondary}`} title={formatDateTime(ev.at)}>
                        {formatTime(ev.at)}
                      </td>
                      <td className={L.nowrap}>
                        <div className={L.stack}>
                          <span className={L.cellTitle}>{ev.actorName ?? a.system}</span>
                          <span className={L.cellSub}>{a.actorTypes[ev.actorType]}</span>
                        </div>
                      </td>
                      <td>
                        <Badge tone={auditTone(ev.action)}>{auditText(t, ev)}</Badge>
                        <div className={`${L.cellSub} mono`} style={{ marginTop: 3 }}>
                          {ev.action}
                        </div>
                      </td>
                      <td className={L.hideSm}>
                        <span className={/[\d:]\/\d/.test(ev.targetName ?? '') ? 'mono' : undefined}>{ev.targetName ?? '–'}</span>
                        {ev.targetType && <div className={L.cellSub}>{ev.targetType}</div>}
                      </td>
                      <td className={`${L.hideMd} mono ${L.secondary}`}>{ev.ip ?? '–'}</td>
                      <td className={L.num}>{hasDetails && <Icon name={open === ev.id ? 'chevronDown' : 'chevronRight'} size={14} style={{ color: 'var(--text-3)' }} />}</td>
                    </tr>
                    {open === ev.id && (
                      <tr>
                        <td colSpan={6} style={{ background: 'var(--bg-sunken)' }}>
                          <pre className="mono" style={{ margin: 0, fontSize: 12, whiteSpace: 'pre-wrap', color: 'var(--text-2)' }}>
                            {JSON.stringify(ev.details, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        {!q.isPending && items.length === 0 && <EmptyState art={false} title={a.empty} />}
      </Card>
      {q.data && q.data.total > items.length && (
        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <Button onClick={() => setLimit((l) => l + PAGE)} loading={q.isFetching}>
            {a.loadMore}
          </Button>
        </div>
      )}
    </Page>
  );
}
