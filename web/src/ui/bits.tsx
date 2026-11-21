import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { handshakeBus } from '../core/bus';
import { formatNumber, initials, shortKey } from '../core/format';
import { useT } from '../i18n';
import type { NetworkColor } from '../api/types';
import { Icon } from './Icon';
import { copyText } from './clipboard';
import s from './bits.module.css';

export type Tone = 'neutral' | 'ok' | 'warn' | 'error' | 'signal' | 'outline';

export function Badge({ tone = 'neutral', children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={[s.badge, className].filter(Boolean).join(' ')} data-tone={tone}>
      {children}
    </span>
  );
}

export type DotState = 'online' | 'offline' | 'idle' | 'warn' | 'error';

/** Status dot. With `peerId`, emits a soft ring on every new handshake (SSE). */
export function StatusDot({ state, peerId, label }: { state: DotState; peerId?: string; label?: string }) {
  const [rings, setRings] = useState<number[]>([]);
  useEffect(() => {
    if (!peerId) return;
    return handshakeBus.subscribe((id) => {
      if (id !== peerId) return;
      const key = performance.now();
      setRings((r) => [...r.slice(-2), key]);
      window.setTimeout(() => setRings((r) => r.filter((k) => k !== key)), 1500);
    });
  }, [peerId]);
  return (
    <span className={s.dotWrap} role={label ? 'img' : undefined} aria-label={label} title={label}>
      <span className={s.dot} data-state={state} />
      {rings.map((k) => (
        <span key={k} className={s.ring} />
      ))}
    </span>
  );
}

export const netColor = (c: NetworkColor | undefined) => `var(--net-${c ?? 'slate'})`;

export function NetworkTag({ name, color }: { name: string; color?: NetworkColor }) {
  return (
    <span className={s.netTag}>
      <span className={s.swatch} style={{ '--c': netColor(color) } as CSSProperties} aria-hidden />
      <span>{name}</span>
    </span>
  );
}

export function useCopy(): [boolean, (text: string) => void] {
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [
    done,
    (text: string) => {
      void copyText(text).then((ok) => {
        if (!ok) return;
        setDone(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setDone(false), 1400);
      });
    },
  ];
}

export function CopyIcon({ done }: { done: boolean }) {
  return (
    <span className={s.copyIcon} data-done={done}>
      <Icon name="copy" size={14} className={s.copy} />
      <Icon name="check" size={14} strokeWidth={2} className={s.check} />
    </span>
  );
}

export function CopyButton({ value, label }: { value: string; label?: string }) {
  const t = useT();
  const [done, copy] = useCopy();
  const l = done ? t.common.copied : (label ?? t.common.copy);
  return (
    <button type="button" className={s.copyBtn} onClick={() => copy(value)} aria-label={l} title={l}>
      <CopyIcon done={done} />
    </button>
  );
}

/** Mono chip for IPs, CIDRs and keys with an inline copy action. Keys are shortened (full value in the tooltip). */
export function AddressChip({ value, short, dim, noCopy }: { value: string | null | undefined; short?: boolean; dim?: boolean; noCopy?: boolean }) {
  const t = useT();
  const [done, copy] = useCopy();
  if (!value) return <span className={s.chip}><span className={s.chipText}>–</span></span>;
  const shown = short ? shortKey(value) : value;
  return (
    <span className={[s.chip, dim && s.dim].filter(Boolean).join(' ')} title={value}>
      <span className={s.chipText} style={noCopy ? { paddingRight: 7 } : undefined}>
        {shown}
      </span>
      {!noCopy && (
        <button
          type="button"
          className={s.chipCopy}
          onClick={(e) => {
            e.stopPropagation();
            copy(value);
          }}
          aria-label={`${done ? t.common.copied : t.common.copy}: ${value}`}
        >
          <CopyIcon done={done} />
        </button>
      )}
    </span>
  );
}

/** A copyable shell command. */
export function Command({ value, prompt = '$' }: { value: string; prompt?: string }) {
  return (
    <div className={s.cmd}>
      <span className={s.cmdPrompt} aria-hidden>
        {prompt}
      </span>
      <code className={s.cmdText}>{value}</code>
      <CopyButton value={value} />
    </div>
  );
}

export function Tag({ children }: { children: ReactNode }) {
  return <span className={s.tag}>{children}</span>;
}

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  return (
    <span className={s.avatar} style={{ width: size, height: size, fontSize: size * 0.38 }} aria-hidden>
      {initials(name)}
    </span>
  );
}

export function CapacityBar({ used, capacity, color, label }: { used: number; capacity: number; color?: NetworkColor; label?: string }) {
  const v = capacity > 0 ? Math.min(1, used / capacity) : 0;
  const level = v > 0.9 ? 'error' : v > 0.75 ? 'warn' : undefined;
  return (
    <div className={s.capacity}>
      <div className={s.capTrack} role="meter" aria-valuemin={0} aria-valuemax={capacity} aria-valuenow={used} aria-label={label}>
        <div className={s.capFill} data-level={level} style={{ '--v': v, '--c': color ? netColor(color) : undefined } as CSSProperties} />
      </div>
      <div className={s.capMeta}>
        <span>
          {formatNumber(used)} / {formatNumber(capacity)}
        </span>
        <span>{Math.round(v * 100)}%</span>
      </div>
    </div>
  );
}

export function Skeleton({ w = '100%', h = 12, r, style }: { w?: number | string; h?: number | string; r?: number; style?: CSSProperties }) {
  return <span className={s.skel} style={{ width: w, height: h, borderRadius: r, ...style }} aria-hidden />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className={s.kbd}>{children}</kbd>;
}

/**
 * Number that counts up on first render, then only rolls the digits that changed.
 * Transform/opacity only; reduced motion shows the value directly.
 */
export function RollingNumber({ value, duration = 700 }: { value: number; duration?: number }) {
  const [shown, setShown] = useState(() => (matchMedia('(prefers-reduced-motion: reduce)').matches ? value : 0));
  const [counting, setCounting] = useState(shown !== value);
  const started = useRef(false);
  const stillKeys = useRef<Set<string> | null>(null);

  useEffect(() => {
    if (started.current || !counting) return;
    started.current = true;
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      setShown(Math.round(value * eased));
      if (p < 1) raf = requestAnimationFrame(tick);
      else setCounting(false);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [counting, duration, value]);

  const text = formatNumber(counting ? shown : value);
  if (counting) return <span className={s.roll}>{text}</span>;
  const chars = text.split('');
  const keys = chars.map((c, i) => `${chars.length - i}-${c}`);
  // Digits present when the count-up settles stay still; only digits that change later roll in.
  if (!stillKeys.current) stillKeys.current = new Set(keys);
  return (
    <span className={s.roll} aria-label={text}>
      {chars.map((c, i) => (
        <span key={keys[i]} className={stillKeys.current!.has(keys[i]) ? undefined : s.digit} aria-hidden>
          {c}
        </span>
      ))}
    </span>
  );
}
