import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import { useApiMutation } from '../../api/queries';
import type { PolicyTestRequest, PolicyTestResult } from '../../api/types';
import { usePeerMap, useUserMap } from '../../features/common';
import { useT } from '../../i18n';
import { Badge } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Field, Input, Select } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { Callout, Card, CardHeader, L } from '../../ui/layout';
import s from './access.module.css';

type FromType = 'peer' | 'user' | 'cidr';

/** source → gateway → destination, drawn in pixel space so the stroke animation stays exact. */
function PathLines({ allowed }: { allowed: boolean }) {
  const ref = useRef<SVGSVGElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.getBoundingClientRect().width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const a = w / 6;
  const b = w / 2;
  const c = (5 * w) / 6;
  const seg1 = `M${a} 20 Q${(a + b) / 2} 8 ${b} 20`;
  const seg2 = `M${b} 20 Q${(b + c) / 2} 32 ${c} 20`;
  return (
    <svg ref={ref} className={s.pathSvg} aria-hidden>
      {w > 0 && (
        <>
          <path className={s.pathBase} d={`${seg1} ${seg2.replace(/^M[^Q]+/, '')}`} />
          <path className={s.pathLine} data-ok={allowed} d={seg1} pathLength={1} />
          {allowed && <path className={`${s.pathLine} ${s.second}`} data-ok="true" d={seg2} pathLength={1} />}
        </>
      )}
    </svg>
  );
}
type ToType = 'peer' | 'cidr';

export function PolicyTester() {
  const t = useT();
  const tt = t.access.tester;
  const peers = usePeerMap();
  const users = useUserMap();
  const [fromType, setFromType] = useState<FromType>('user');
  const [from, setFrom] = useState('');
  const [toType, setToType] = useState<ToType>('peer');
  const [to, setTo] = useState('');
  const [protocol, setProtocol] = useState<'tcp' | 'udp' | 'icmp'>('tcp');
  const [port, setPort] = useState('22');
  const [run, setRun] = useState(0);
  const test = useApiMutation((body: PolicyTestRequest) => api.post<PolicyTestResult>('/policies/test', body));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const body: PolicyTestRequest = {
      from: fromType === 'peer' ? { peerId: from } : fromType === 'user' ? { userId: from } : { cidr: from },
      to: toType === 'peer' ? { peerId: to } : { cidr: to },
      protocol,
      ...(protocol !== 'icmp' && port ? { port: Number(port) } : {}),
    };
    test.mutate(body, { onSuccess: () => setRun((r) => r + 1) });
  };

  const machines = peers.list.filter((p) => p.kind === 'machine');
  const peerOptions = (
    <>
      <option value="">{tt.choosePeer}</option>
      <optgroup label={t.common.kinds.machine}>
        {machines.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name} · {p.ipv4}
          </option>
        ))}
      </optgroup>
      <optgroup label={t.common.kinds.device}>
        {peers.list
          .filter((p) => p.kind === 'device')
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.ipv4}
            </option>
          ))}
      </optgroup>
    </>
  );
  const r = test.data;
  const ready = !!from && !!to && (protocol === 'icmp' || !!port);

  return (
    <>
      <Card>
        <CardHeader title={tt.title} sub={tt.text} icon="play" />
        <form className={L.cardBody} onSubmit={submit}>
          <div className={s.tester}>
            <Field label={tt.from}>
              {() => (
                <div className={s.pair}>
                  <Select
                    value={fromType}
                    aria-label={tt.from}
                    onChange={(e) => {
                      setFromType(e.target.value as FromType);
                      setFrom('');
                    }}
                  >
                    {(['user', 'peer', 'cidr'] as const).map((x) => (
                      <option key={x} value={x}>
                        {tt.fromTypes[x]}
                      </option>
                    ))}
                  </Select>
                  {fromType === 'cidr' ? (
                    <Input mono placeholder="192.168.1.50" value={from} onChange={(e) => setFrom(e.target.value)} aria-label={tt.from} />
                  ) : fromType === 'user' ? (
                    <Select value={from} onChange={(e) => setFrom(e.target.value)} aria-label={tt.from}>
                      <option value="">{tt.chooseUser}</option>
                      {users.list.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.displayName}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Select value={from} onChange={(e) => setFrom(e.target.value)} aria-label={tt.from}>
                      {peerOptions}
                    </Select>
                  )}
                </div>
              )}
            </Field>
            <Field label={tt.to}>
              {() => (
                <div className={s.pair}>
                  <Select
                    value={toType}
                    aria-label={tt.to}
                    onChange={(e) => {
                      setToType(e.target.value as ToType);
                      setTo('');
                    }}
                  >
                    {(['peer', 'cidr'] as const).map((x) => (
                      <option key={x} value={x}>
                        {tt.toTypes[x]}
                      </option>
                    ))}
                  </Select>
                  {toType === 'cidr' ? (
                    <Input mono placeholder="192.168.1.20" value={to} onChange={(e) => setTo(e.target.value)} aria-label={tt.to} />
                  ) : (
                    <Select value={to} onChange={(e) => setTo(e.target.value)} aria-label={tt.to}>
                      {peerOptions}
                    </Select>
                  )}
                </div>
              )}
            </Field>
            <Field label={`${tt.protocol} / ${tt.port}`}>
              {() => (
                <div className={s.svcPair}>
                  <Select value={protocol} onChange={(e) => setProtocol(e.target.value as typeof protocol)} aria-label={tt.protocol}>
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                    <option value="icmp">ICMP</option>
                  </Select>
                  <Input
                    mono
                    type="number"
                    min={1}
                    max={65535}
                    disabled={protocol === 'icmp'}
                    value={protocol === 'icmp' ? '' : port}
                    onChange={(e) => setPort(e.target.value)}
                    aria-label={tt.port}
                  />
                </div>
              )}
            </Field>
            <Button type="submit" variant="primary" icon="play" loading={test.isPending} disabled={!ready}>
              {tt.run}
            </Button>
          </div>
        </form>
      </Card>

      {test.isError && <Callout tone="error">{test.error.message}</Callout>}
      {!r && !test.isError && <p className={L.muted}>{tt.idle}</p>}
      {r && (
        <Card key={run}>
          <div className={s.path}>
            <div className={s.pathRow}>
              <PathLines allowed={r.allowed} />
              <div className={s.hop}>
                <span className={s.hopDot} data-tone={r.allowed ? 'ok' : 'error'} />
                <span className={s.hopLabel}>{r.path.from.label}</span>
                <span className={s.hopAddr}>{r.path.from.address}</span>
              </div>
              <div className={s.hop}>
                <span className={s.hopDot} data-tone={r.allowed ? 'gw' : 'error'}>
                  {r.allowed ? <Icon name="gateway" size={15} /> : <Icon name="x" size={15} strokeWidth={2.4} className={s.stop} />}
                </span>
                <span className={s.hopLabel}>{r.path.gateway.label}</span>
                <span className={s.hopAddr}>{r.allowed ? 'nftables' : tt.stoppedAt(r.path.gateway.label)}</span>
              </div>
              <div className={s.hop} style={{ opacity: r.allowed ? 1 : 0.5 }}>
                <span className={s.hopDot} data-tone={r.allowed ? 'ok' : undefined} />
                <span className={s.hopLabel}>{r.path.to.label}</span>
                <span className={s.hopAddr}>
                  {r.path.to.address}
                  {protocol !== 'icmp' ? `:${port}` : ''}
                </span>
              </div>
            </div>
          </div>
          <div className={s.verdict}>
            <Badge tone={r.allowed ? 'ok' : 'error'}>{r.allowed ? tt.allowed : tt.denied}</Badge>
            {r.allowed ? (
              <>
                <span className={L.secondary}>{tt.allowedBy}</span>
                {r.matched.map((m) => (
                  <Link key={m.id} to={`/access/${m.id}`} className="mono">
                    {m.name}
                  </Link>
                ))}
              </>
            ) : (
              <span className={L.secondary}>{r.reason}</span>
            )}
          </div>
        </Card>
      )}
    </>
  );
}
