import { downloadUrl, useDownloads, type DownloadFile } from '../../api/downloads';
import { useState } from 'react';
import { useList } from '../../api/queries';
import type { Network } from '../../api/types';
import { formatBytes, formatDuration } from '../../core/format';
import { useT } from '../../i18n';
import { Command, NetworkTag, Skeleton } from '../../ui/bits';
import { Button, ButtonLink } from '../../ui/Button';
import { WireGuardDialog } from '../../features/wireguard/WireGuardDialog';
import { Card, CardHeader, L, Page, PageHeader } from '../../ui/layout';
import { installCmd } from '../Keys';
import s from './member.module.css';

export function ConnectPage() {
  const t = useT();
  const c = t.member.connect;
  const nets = useList<Network>('/networks', { joinable: true });
  const list = nets.data?.items ?? [];
  const first = list[0];
  const dl = useDownloads();
  const files = dl.data?.files ?? [];
  const desktop = files.filter((f) => f.kind === 'desktop' && f.os === 'linux');
  const windows = files.filter((f) => f.kind === 'desktop' && f.os === 'windows');
  const macos = files.filter((f) => f.kind === 'desktop' && f.os === 'macos');
  const android = files.find((f) => f.os === 'android');
  const cli = files.filter((f) => f.kind === 'cli');
  const archs = [...new Set(cli.map((f) => f.arch))];
  const [phone, setPhone] = useState(false);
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
            {cli.length > 0 && (
              <div className={s.downloads}>
                <span className={s.stepTitle}>{c.packages}</span>
                <span className={L.muted} style={{ fontSize: 'var(--fs-sm)' }}>{c.packagesText}</span>
                {archs.map((arch) => (
                  <div key={arch} className={s.dlRow}>
                    <code className={s.dlArch}>{arch}</code>
                    {cli
                      .filter((f) => f.arch === arch)
                      .map((f) => (
                        <DownloadLink key={f.name} file={f} label={f.format === 'binary' ? c.binary : `.${f.format}`} />
                      ))}
                  </div>
                ))}
                <span className={s.formats}>
                  {dl.data && c.version(dl.data.version)} ·{' '}
                  <a href={downloadUrl('SHA256SUMS')} download>
                    {c.checksums}
                  </a>
                </span>
              </div>
            )}
          </div>
        </Card>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
          <Card>
            <CardHeader title={c.desktop} icon="monitor" />
            <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <p className={L.secondary}>{c.desktopText}</p>
              {dl.isPending && <Skeleton w="70%" h={36} />}
              {desktop.length > 0 && (
                <>
                  {windows.length > 0 && <span className={s.stepTitle}>{c.linux}</span>}
                  <div className={s.dlRow}>
                    {desktop.map((f, i) => (
                      <DownloadLink
                        key={f.name}
                        file={f}
                        variant={i === 0 ? 'primary' : 'secondary'}
                        label={`${f.format === 'deb' ? c.deb : f.format === 'rpm' ? c.rpm : f.name} · ${f.arch}`}
                      />
                    ))}
                  </div>
                  <span className={L.muted} style={{ fontSize: 'var(--fs-sm)' }}>{c.desktopInstall}</span>
                  <Command value={`sudo apt install ./${desktop.find((f) => f.format === 'deb')?.name ?? desktop[0].name}`} />
                  <span className={s.formats}>{c.desktopNeedsAgent}</span>
                </>
              )}
              {windows.length > 0 && (
                <>
                  {desktop.length > 0 && <span className={s.stepTitle}>{c.windows}</span>}
                  <div className={s.dlRow}>
                    {windows.map((f, i) => (
                      <DownloadLink key={f.name} file={f} variant={i === 0 ? 'primary' : 'secondary'} label={`${c.windowsSetup} · ${f.arch}`} />
                    ))}
                  </div>
                  <span className={s.formats}>{c.windowsText}</span>
                </>
              )}
              {macos.length > 0 && (
                <>
                  {desktop.length + windows.length > 0 && <span className={s.stepTitle}>{c.macos}</span>}
                  <div className={s.dlRow}>
                    {macos.map((f) => (
                      <DownloadLink key={f.name} file={f} variant="primary" label={c.macosSetup} />
                    ))}
                  </div>
                  <span className={s.formats}>{c.macosText}</span>
                </>
              )}
              {desktop.length + windows.length + macos.length === 0 && !dl.isPending && (
                <span className={s.formats}>
                  {c.desktopFormats} · {c.noDownloads}
                </span>
              )}
            </div>
          </Card>
          <Card>
            <CardHeader title={c.phone} icon="phone" />
            <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
              {android && (
                <>
                  <DownloadLink file={android} variant="primary" label={c.androidApp} />
                  <span className={s.formats}>{c.androidText}</span>
                </>
              )}
              <p className={L.secondary}>{c.phoneText}</p>
              <Button variant={android ? 'secondary' : 'primary'} icon="qr" disabled={!nets.isPending && list.length === 0} onClick={() => setPhone(true)}>
                {c.phoneButton}
              </Button>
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
      <WireGuardDialog open={phone} onClose={() => setPhone(false)} scope="member" />
    </Page>
  );
}

function DownloadLink({ file, label, variant = 'secondary' }: { file: DownloadFile; label: string; variant?: 'primary' | 'secondary' }) {
  return (
    <ButtonLink
      href={downloadUrl(file)}
      download
      size="sm"
      variant={variant}
      icon="download"
      title={`${file.name} · ${formatBytes(file.size)} · sha256 ${file.sha256}`}
    >
      {label} <span className={s.dlSize}>{formatBytes(file.size)}</span>
    </ButtonLink>
  );
}
