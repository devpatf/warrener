import type { Resource, Service } from '../bridge/types';
import { useCopy } from '../lib/hooks';
import { t } from '../lib/i18n';
import { Check, Host, Motif, Subnet } from './icons';

export type ResourcesState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ok'; items: Resource[] };

function svcLabel(s: Service): string {
  if (s.protocol === 'any') return t('svc.any');
  if (s.protocol === 'icmp') return 'ping';
  return `${s.protocol} ${s.ports}`;
}

/** What policy lets this device reach. A click copies the DNS name (or address). */
export function Resources({ state, live }: { state: ResourcesState; live: boolean }) {
  const { copied, copy } = useCopy();
  const count = state.kind === 'ok' ? state.items.length : null;
  return (
    <section className="resources" aria-labelledby="res-h">
      <header className="section-h">
        <h2 id="res-h">{t('resources')}</h2>
        {count !== null && <span className="count tnum">{count}</span>}
      </header>
      {!live ? (
        <Empty text={t('resources.off')} />
      ) : state.kind === 'loading' || state.kind === 'idle' ? (
        <ul className="res-list" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <li key={i} className="res-skeleton" />
          ))}
        </ul>
      ) : state.kind === 'error' ? (
        <Empty text={`${t('resources.error')} ${state.message}`} />
      ) : state.items.length === 0 ? (
        <Empty text={t('resources.empty')} />
      ) : (
        <ul className="res-list">
          {state.items.map((r, i) => {
            const target = r.dnsName || r.address;
            const key = `${r.name}-${i}`;
            const done = copied === key;
            return (
              <li key={key} style={{ '--i': i } as React.CSSProperties}>
                <button type="button" className={`res ${done ? 'is-copied' : ''}`} onClick={() => copy(target, key)} title={`${t('resources.copy')}: ${target}`}>
                  <span className="res-ico" aria-hidden="true">
                    {r.via === 'route' ? <Subnet size={15} /> : <Host size={15} />}
                  </span>
                  <span className="res-main">
                    <span className="res-name">
                      {r.name}
                      {r.via === 'route' && <span className="tag">{t('via.route')}</span>}
                    </span>
                    <span className="res-addr mono">{done ? t('copied') : r.dnsName ? `${r.dnsName}` : r.address}</span>
                  </span>
                  <span className="res-svcs">
                    {done ? (
                      <Check size={16} className="res-check" />
                    ) : (
                      r.services.slice(0, 2).map((s, j) => (
                        <span key={j} className="svc mono">
                          {svcLabel(s)}
                        </span>
                      ))
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="empty">
      <Motif size={28} className="empty-motif" />
      <p>{text}</p>
    </div>
  );
}
