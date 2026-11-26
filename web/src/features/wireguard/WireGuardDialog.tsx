import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api/client';
import { useApiMutation, useList } from '../../api/queries';
import type { ConfigPeerResponse, Network, Peer, PeerKind, Segment, User } from '../../api/types';
import { parseSubnets, SubnetFields, type RouteMode } from './SubnetFields';
import { useAuth } from '../../core/auth';
import { configFileName, defaultOptions, downloadText, generateKeyPair, hasApprovedRoutes, renderConfig, type ConfigOptions } from '../../core/wireguard';
import { useT } from '../../i18n';
import { Command, useCopy } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Dialog, useConfirm } from '../../ui/Dialog';
import { Checkbox, Field, Input, Segmented, Select } from '../../ui/Field';
import { Callout, L } from '../../ui/layout';
import { QrCode } from '../../ui/QrCode';
import { useToast } from '../../ui/Toast';
import { TagInput } from '../common';
import s from './wireguard.module.css';

const DAY = 86400_000;
const EXPIRY: Record<string, number | null | undefined> = { never: null, '30d': 30 * DAY, '90d': 90 * DAY, '365d': 365 * DAY };
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

interface Props {
  open: boolean;
  onClose: () => void;
  /** admin: /peers/wireguard (hosts and devices of anyone); member: /me/devices/wireguard. */
  scope: 'admin' | 'member';
  kind?: PeerKind;
  /** Set: issue a new key pair for this config peer instead of creating one. */
  peer?: Peer;
}

interface Result {
  res: ConfigPeerResponse;
  privateKey: string;
}

/**
 * Creates a peer without agent (or rotates its key) and shows its wg-quick config once. The key pair is
 * generated here; only the public key goes to the server.
 */
export function WireGuardDialog({ open, onClose, scope, kind: presetKind = 'device', peer }: Props) {
  const t = useT();
  const w = t.peers.wireguard;
  const toast = useToast();
  const { user } = useAuth();
  const admin = scope === 'admin';
  const kind = peer?.kind ?? presetKind;
  const nets = useList<Network>(open ? '/networks' : null, admin ? undefined : { joinable: true });
  const netList = useMemo(() => nets.data?.items ?? [], [nets.data]);
  const users = useList<User>(open && admin && kind === 'device' && !peer ? '/users' : null);
  // An expired config needs a new validity, "keep" would leave it expired.
  const expired = !!peer?.expiresAt && new Date(peer.expiresAt) <= new Date();
  const init = () => ({
    name: '',
    networkId: '',
    segmentId: '',
    tags: [] as string[],
    userId: '',
    expiry: peer ? (expired ? 'never' : 'keep') : 'never',
    subnets: '',
    subnetMode: 'masquerade' as RouteMode,
  });
  const [form, setForm] = useState(init);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (open) {
      setForm(init());
      setResult(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  useEffect(() => {
    if (open && !peer && !form.networkId && netList[0]) setForm((x) => ({ ...x, networkId: netList[0].id }));
  }, [open, peer, netList, form.networkId]);
  const segs = useList<Segment>(admin && !peer && kind === 'machine' && form.networkId ? `/networks/${form.networkId}/segments` : null);

  const invalidates = admin ? ['/peers', '/overview', '/networks'] : ['/me/devices'];
  const submit = useApiMutation(async (): Promise<Result> => {
    const keys = generateKeyPair();
    const expiresAt = form.expiry === 'keep' ? undefined : EXPIRY[form.expiry] ? new Date(Date.now() + EXPIRY[form.expiry]!).toISOString() : null;
    let res: ConfigPeerResponse;
    if (peer) {
      res = await api.post<ConfigPeerResponse>(admin ? `/peers/${peer.id}/wireguard` : `/me/devices/${peer.id}/wireguard`, { publicKey: keys.publicKey, expiresAt });
    } else if (admin) {
      res = await api.post<ConfigPeerResponse>('/peers/wireguard', {
        kind,
        name: form.name,
        publicKey: keys.publicKey,
        networkId: form.networkId,
        ...(kind === 'machine'
          ? { segmentId: form.segmentId || undefined, tags: form.tags, advertiseRoutes: parseSubnets(form.subnets).map((cidr) => ({ cidr, mode: form.subnetMode })) }
          : { userId: form.userId || undefined }),
        expiresAt: expiresAt ?? undefined,
      });
    } else {
      res = await api.post<ConfigPeerResponse>('/me/devices/wireguard', { name: form.name, publicKey: keys.publicKey, networkId: form.networkId || undefined, expiresAt: expiresAt ?? undefined });
    }
    return { res, privateKey: keys.privateKey };
  }, invalidates);

  if (result) {
    const net = netList.find((n) => n.id === result.res.peer.networkId);
    return <ResultDialog open={open} onClose={onClose} result={result} network={net} />;
  }

  const title = peer ? w.rotateTitle(peer.name) : kind === 'machine' ? w.titleMachine : w.titleDevice;
  const nameOk = NAME_RE.test(form.name);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={peer ? w.rotateText : kind === 'machine' ? w.introMachine : w.introDevice}
      width={600}
      onSubmit={() => submit.mutate(undefined, { onSuccess: setResult, onError: (e) => toast.error(t.common.actionFailed, e) })}
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button type="submit" variant={peer ? 'danger' : 'primary'} icon="key" loading={submit.isPending} disabled={!peer && (!nameOk || !form.networkId)}>
            {peer ? w.rotateSubmit : w.submit}
          </Button>
        </>
      }
    >
      {!peer && !nets.isPending && netList.length === 0 && <Callout tone="warn">{t.member.connect.noNetworks}</Callout>}
      <div className={L.formGrid}>
        {!peer && (
          <>
            <Field label={t.common.name} hint={w.nameHint} className={L.full}>
              {(id, desc) => (
                <Input
                  id={id}
                  mono
                  required
                  autoFocus
                  aria-describedby={desc}
                  placeholder={kind === 'machine' ? 'nas' : 'pixel-9'}
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-') })}
                />
              )}
            </Field>
            {netList.length > 1 || admin ? (
              <Field label={t.common.network}>
                {(id) => (
                  <Select id={id} value={form.networkId} onChange={(e) => setForm({ ...form, networkId: e.target.value, segmentId: '' })}>
                    {netList.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            ) : null}
            {admin && kind === 'machine' && (
              <>
                <Field label={t.common.segment}>
                  {(id) => (
                    <Select id={id} value={form.segmentId} onChange={(e) => setForm({ ...form, segmentId: e.target.value })}>
                      <option value="">{t.keys.form.segmentAuto}</option>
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
                <Field label={t.common.tags} hint={t.peers.detail.tagsHint} className={L.full}>
                  {(id) => <TagInput id={id} value={form.tags} onChange={(tags) => setForm({ ...form, tags })} placeholder="storage" />}
                </Field>
                <SubnetFields
                  subnets={form.subnets}
                  mode={form.subnetMode}
                  onChange={(subnets, subnetMode) => setForm({ ...form, subnets, subnetMode })}
                />
              </>
            )}
            {admin && kind === 'device' && (
              <Field label={w.owner}>
                {(id) => (
                  <Select id={id} value={form.userId} onChange={(e) => setForm({ ...form, userId: e.target.value })}>
                    <option value="">{w.ownerSelf(user?.displayName ?? '')}</option>
                    {users.data?.items
                      .filter((u) => u.id !== user?.id)
                      .map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.displayName} · {u.email}
                        </option>
                      ))}
                  </Select>
                )}
              </Field>
            )}
          </>
        )}
        <Field label={w.expires} hint={w.expiresHint}>
          {(id) => (
            <Select id={id} value={form.expiry} onChange={(e) => setForm({ ...form, expiry: e.target.value })}>
              {peer && !expired && <option value="keep">{w.expiry.keep}</option>}
              {Object.keys(EXPIRY).map((k) => (
                <option key={k} value={k}>
                  {w.expiry[k]}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      <Callout icon="lock">{w.keyInBrowser}</Callout>
    </Dialog>
  );
}

function ResultDialog({ open, onClose, result, network }: { open: boolean; onClose: () => void; result: Result; network?: Network }) {
  const t = useT();
  const w = t.peers.wireguard;
  const confirm = useConfirm();
  const [opts, setOpts] = useState<ConfigOptions>(() => defaultOptions(result.res.wireguard));
  const [saved, setSaved] = useState(false);
  const [copied, copy] = useCopy();
  const { peer, wireguard } = result.res;
  const text = useMemo(
    () => renderConfig(wireguard, result.privateKey, opts, `Warrener · ${peer.name}${network ? ` · ${network.name}` : ''}`),
    [wireguard, result.privateKey, opts, peer.name, network],
  );
  const file = configFileName(network?.slug ?? peer.name);
  const machine = peer.kind === 'machine';

  const close = async () => {
    if (!saved && !(await confirm({ title: w.closeTitle, message: w.closeText, confirmLabel: w.closeConfirm, danger: true }))) return;
    onClose();
  };

  return (
    <Dialog
      open={open}
      onClose={() => void close()}
      title={w.readyTitle(peer.name)}
      description={`${peer.ipv4} · ${peer.dnsName}`}
      width={820}
      footer={
        <Button variant="primary" icon="check" onClick={() => void close()}>
          {w.done}
        </Button>
      }
    >
      <Callout tone="warn" icon="lock">
        {w.once}
      </Callout>
      <div className={s.result}>
        <div className={s.qr}>
          <QrCode value={text} size={248} label={w.qrLabel} ecc="L" />
          <span className={s.qrHint}>{w.qrHint}</span>
        </div>
        <div className={s.side}>
          <div className={s.actions}>
            <Button
              variant="primary"
              icon="download"
              onClick={() => {
                downloadText(`${file}.conf`, text);
                setSaved(true);
              }}
            >
              {w.download(`${file}.conf`)}
            </Button>
            <Button
              icon={copied ? 'check' : 'copy'}
              onClick={() => {
                copy(text);
                setSaved(true);
              }}
            >
              {copied ? t.common.copied : t.common.copy}
            </Button>
          </div>
          <pre className={s.config} aria-label={w.configLabel}>
            {text.replace(/^PrivateKey = .*$/m, 'PrivateKey = ••••••••••••••••••••••••••••••••••••••••••••')}
          </pre>
          <Field label={w.routes} hint={opts.routes === 'overlay' ? w.routesOverlayHint : w.routesAllowedHint}>
            {() => (
              <Segmented
                label={w.routes}
                value={opts.routes}
                onChange={(routes) => setOpts({ ...opts, routes })}
                options={[
                  { value: 'overlay', label: w.routesOverlay },
                  { value: 'allowed', label: w.routesAllowed },
                ]}
              />
            )}
          </Field>
          <div className={s.checks}>
            <Checkbox label={w.ipv6} checked={opts.ipv6} onChange={(e) => setOpts({ ...opts, ipv6: e.target.checked })} />
            <Checkbox label={w.dns} hint={w.dnsHint} checked={opts.dns} onChange={(e) => setOpts({ ...opts, dns: e.target.checked })} />
            {hasApprovedRoutes(wireguard) && (
              <Checkbox label={w.forwarding} hint={w.forwardingHint} checked={opts.forwarding} onChange={(e) => setOpts({ ...opts, forwarding: e.target.checked })} />
            )}
          </div>
        </div>
      </div>
      <div className={s.howto}>
        <span className={s.howtoTitle}>{machine ? w.howtoLinux : w.howtoPhone}</span>
        {machine ? (
          <>
            <Command value={`sudo install -m 600 ${file}.conf /etc/wireguard/`} />
            <Command value={`sudo systemctl enable --now wg-quick@${file}`} />
            <span className={s.note}>{w.howtoLinuxNote}</span>
          </>
        ) : (
          <ol className={s.steps}>
            {w.phoneSteps.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ol>
        )}
      </div>
    </Dialog>
  );
}
