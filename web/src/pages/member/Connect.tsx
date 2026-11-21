import { useList } from '../../api/queries';
import type { Network } from '../../api/types';
import { formatDuration } from '../../core/format';
import { useT } from '../../i18n';
import { Command, NetworkTag, Skeleton } from '../../ui/bits';
import { Card, CardHeader, L, Page, PageHeader } from '../../ui/layout';
import { installCmd } from '../Keys';
import s from './member.module.css';

export function ConnectPage() {
  const t = useT();
  const c = t.member.connect;
  const nets = useList<Network>('/networks', { joinable: true });
  const list = nets.data?.items ?? [];
  const first = list[0];
  return (
    <Page>
      <PageHeader title={c.title} subtitle={c.subtitle} />
      <div className={L.grid2}>
        <Card>
          <CardHeader title={c.cli} icon="terminal" />
          <div className={L.cardBody}>
            <ol className={s.steps}>
              <li className={s.step}>
                <div className={s.stepBody}>
                  <span className={s.stepTitle}>{c.step1}</span>
                  <Command value={installCmd()} />
                </div>
              </li>
              <li className={s.step}>
                <div className={s.stepBody}>
                  <span className={s.stepTitle}>{c.step2}</span>
                  <Command value={`wrn login --server ${location.origin}`} />
                  <span className={L.muted} style={{ fontSize: 'var(--fs-sm)' }}>
                    {c.headless} <code>wrn login --device</code>
                  </span>
                </div>
              </li>
              <li className={s.step}>
                <div className={s.stepBody}>
                  <span className={s.stepTitle}>{first ? c.step3Network(first.name) : c.step3}</span>
                  <Command value={first ? `wrn up --network ${first.slug}` : 'wrn up'} />
                </div>
              </li>
            </ol>
          </div>
        </Card>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
          <Card>
            <CardHeader title={c.desktop} icon="monitor" />
            <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p className={L.secondary}>{c.desktopText}</p>
              <span className={s.formats}>{c.desktopFormats}</span>
            </div>
          </Card>
          <Card>
            <CardHeader title={c.networks} icon="network" />
            <div className={s.nets}>
              {nets.isPending && (
                <div className={s.netRow}>
                  <Skeleton w="60%" />
                </div>
              )}
              {!nets.isPending && list.length === 0 && <div className={s.netRow}>{c.noNetworks}</div>}
              {list.map((n) => (
                <div key={n.id} className={s.netRow}>
                  <NetworkTag name={n.name} color={n.color} />
                  <span className={L.muted} style={{ fontSize: 'var(--fs-sm)' }}>
                    <code>{n.slug}</code> · {c.session(formatDuration(n.deviceSessionTtlSeconds))}
                  </span>
                </div>
              ))}
            </div>
          </Card>
        </div>
      </div>
    </Page>
  );
}
