import type { Status } from '../bridge/types';
import { useCopy } from '../lib/hooks';
import { ago, bytes, t } from '../lib/i18n';
import { Check, Copy, Down, Up } from './icons';

/** Own overlay addresses as mono chips with copy, plus a quiet tunnel meta line. */
export function AddressCard({ status, now }: { status: Status; now: number }) {
  const { copied, copy } = useCopy();
  const peer = status.peer;
  if (!peer) return null;
  const rows = [
    { k: 'IPv4', v: peer.ipv4 },
    { k: 'IPv6', v: peer.ipv6 },
  ].filter((r) => r.v);
  const gw = status.gateway;
  const hs = gw?.lastHandshake ? Date.parse(gw.lastHandshake) : NaN;
  return (
    <section className="card addr" aria-label="Addresses">
      {rows.map((r) => (
        <button key={r.k} type="button" className="addr-row" onClick={() => copy(r.v, r.k)} title={t('addr.copy', { what: r.k })}>
          <span className="addr-k">{r.k}</span>
          <span className="mono addr-v">{r.v}</span>
          <span className={`copy-ico ${copied === r.k ? 'is-done' : ''}`} aria-hidden="true">
            <Copy size={14} className="i-copy" />
            <Check size={14} className="i-check" />
          </span>
          <span className="sr-only" aria-live="polite">{copied === r.k ? t('copied') : ''}</span>
        </button>
      ))}
      {gw && (
        <div className="addr-meta">
          <span className={`hs-dot ${Number.isFinite(hs) && now - hs < 180_000 ? 'is-fresh' : ''}`} aria-hidden="true" />
          <span>{Number.isFinite(hs) ? t('handshake', { ago: ago(now - hs) }) : t('handshake.none')}</span>
          <span className="meta-sep" aria-hidden="true" />
          <span className="tnum meta-traffic" title="received / sent">
            <Down size={12} /> {bytes(gw.rxBytes)} <Up size={12} /> {bytes(gw.txBytes)}
          </span>
        </div>
      )}
    </section>
  );
}
