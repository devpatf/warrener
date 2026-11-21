import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Icon, type IconName } from './Icon';
import { Command } from './bits';
import { TunnelArt } from './Logo';
import s from './layout.module.css';

export const L = s;

export function Page({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return (
    <div className={s.page} style={wide ? { maxWidth: 1600 } : undefined}>
      {children}
    </div>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
  crumbs,
  titleExtra,
  titleTransition,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  crumbs?: { label: string; to: string }[];
  titleExtra?: ReactNode;
  titleTransition?: string;
}) {
  return (
    <header className={s.pageHeader}>
      <div className={s.pageTitleBlock}>
        {crumbs && (
          <nav className={s.crumbs} aria-label="Breadcrumb">
            {crumbs.map((c) => (
              <span key={c.to} style={{ display: 'contents' }}>
                <Link to={c.to} viewTransition>
                  {c.label}
                </Link>
                <Icon name="chevronRight" size={12} />
              </span>
            ))}
          </nav>
        )}
        <h1 className={s.pageTitle}>
          <span style={titleTransition ? { viewTransitionName: titleTransition } : undefined}>{title}</span>
          {titleExtra}
        </h1>
        {subtitle && <p className={s.pageSub}>{subtitle}</p>}
      </div>
      {actions && <div className={s.actions}>{actions}</div>}
    </header>
  );
}

export function Card({ children, className, pad }: { children: ReactNode; className?: string; pad?: boolean }) {
  return <section className={[s.card, pad && s.cardPad, className].filter(Boolean).join(' ')}>{children}</section>;
}

export function CardHeader({ title, sub, actions, icon }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode; icon?: IconName }) {
  return (
    <div className={s.cardHead}>
      <h2 className={s.cardTitle}>
        {icon && <Icon name={icon} size={16} style={{ color: 'var(--text-3)' }} />}
        {title}
        {sub && <span className={s.cardSub}>{sub}</span>}
      </h2>
      {actions && <div className={s.actions}>{actions}</div>}
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, tabs, label }: { value: T; onChange: (v: T) => void; tabs: { value: T; label: string; count?: number }[]; label: string }) {
  return (
    <div className={s.tabs} role="tablist" aria-label={label}>
      {tabs.map((tab) => (
        <button key={tab.value} type="button" role="tab" className={s.tab} aria-selected={tab.value === value} onClick={() => onChange(tab.value)}>
          {tab.label}
          {tab.count != null && <span className={s.tabCount}>{tab.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function EmptyState({ title, text, command, actions, art = true }: { title: string; text?: ReactNode; command?: string; actions?: ReactNode; art?: boolean }) {
  return (
    <div className={s.empty}>
      {art && <TunnelArt className={s.emptyArt} />}
      <div className={s.emptyTitle}>{title}</div>
      {text && <p className={s.emptyText}>{text}</p>}
      {command && (
        <div className={s.emptyCmd}>
          <Command value={command} />
        </div>
      )}
      {actions && <div className={s.emptyActions}>{actions}</div>}
    </div>
  );
}

export function Callout({ tone, icon = 'info', children }: { tone?: 'warn' | 'error'; icon?: IconName; children: ReactNode }) {
  return (
    <div className={s.callout} data-tone={tone}>
      <Icon name={icon} size={16} />
      <div className={s.calloutBody}>{children}</div>
    </div>
  );
}
