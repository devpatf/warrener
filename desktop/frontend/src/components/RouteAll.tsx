import { useEffect, useRef, useState } from 'react';
import type { Status, View } from '../bridge/types';
import { t } from '../lib/i18n';
import { Check, Chevron } from './icons';

interface Props {
  view: View;
  /** Connected: only then does the daemon know whether the network map allows internet access. */
  live: boolean;
  onChange(enabled: boolean): void;
  /** Chooses the way out: an exit profile id, '' for the gateway's own uplink. */
  onWayOut(id: string): void;
}

export interface WayOut {
  id: string;
  name: string;
  hint?: string | null;
  /** A chosen profile the network map no longer offers. */
  unavailable?: boolean;
}

/**
 * The ways out to the internet: the gateway's own uplink (while the map allows it, internetAllowed) and the exit
 * profiles the network map offers. A chosen way out that is not (or no longer) allowed stays listed, marked, so the
 * choice remains visible.
 */
export function wayOutOptions(st: Status): WayOut[] {
  const chosen = st.exitProfile || '';
  const profiles = st.exitProfiles ?? [];
  const out: WayOut[] = [];
  if (st.internetAllowed) out.push({ id: '', name: t('wayout.gateway'), hint: t('wayout.gateway.hint') });
  else if (!chosen) out.push({ id: '', name: t('wayout.gateway'), unavailable: true });
  for (const p of profiles) out.push({ id: p.id, name: p.name, hint: p.description });
  if (chosen && !profiles.some((p) => p.id === chosen)) out.push({ id: chosen, name: t('wayout.unknown'), unavailable: true });
  return out;
}

/** The hint under the switch: what routing all traffic does right now, or why it does not. */
function hintFor(st: Status, live: boolean, current?: WayOut): { key: Parameters<typeof t>[0]; warn: boolean; name?: string } {
  const on = !!st.routeAll;
  if (st.exitProfile) {
    // A profile is allowed while the map offers it (exitProfiles); it is active once the gateway steers this device.
    if (current?.unavailable) return live ? { key: 'wayout.unavailable', warn: true } : { key: 'routeall.hint', warn: false };
    if (on && live && !st.routeAllActive) return { key: 'wayout.pending', warn: false, name: current?.name };
    if (on) return { key: 'wayout.via', warn: false, name: current?.name };
    return { key: 'routeall.hint', warn: false };
  }
  if (live && !st.routeAllAllowed) return { key: 'routeall.denied', warn: true };
  return { key: 'routeall.hint', warn: false };
}

/**
 * "Route all traffic through Warrener". The switch always shows the stored choice and can always be
 * turned off; while the map does not allow it, it has no effect, and the hint says so. Below it, the way out
 * (gateway or an exit profile) when there is a choice to make.
 */
export function RouteAll({ view, live, onChange, onWayOut }: Props) {
  const st = view.status;
  if (!st) return null;
  const on = !!st.routeAll;
  const options = wayOutOptions(st);
  const chosen = st.exitProfile || '';
  const current = options.find((o) => o.id === chosen);
  const showWayOut = options.length > 1 || !!chosen;
  const hint = hintFor(st, live, current);
  const denied = hint.warn;
  return (
    <section className="card route-all">
      <button type="button" className="switch-row" role="switch" aria-checked={on} disabled={!!view.busy} onClick={() => onChange(!on)}>
        <span>
          <span className="switch-label">{t('routeall.label')}</span>
          <span className={`switch-hint ${denied ? 'is-warn' : ''}`}>{t(hint.key, { name: hint.name ?? '' })}</span>
          {view.os === 'darwin' && on && !denied && !chosen && <span className="switch-hint">{t('routeall.macos')}</span>}
        </span>
        <span className={`switch ${on ? 'is-on' : ''} ${on && denied ? 'is-inert' : ''}`} aria-hidden="true">
          <span className="switch-knob" />
        </span>
      </button>
      {showWayOut && (
        <WayOutPicker options={options} current={current} disabled={!!view.busy} onSelect={(id) => id !== chosen && onWayOut(id)} />
      )}
    </section>
  );
}

function WayOutPicker({ options, current, disabled, onSelect }: { options: WayOut[]; current?: WayOut; disabled: boolean; onSelect(id: string): void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  return (
    <div className="wayout">
      <span className="wayout-label">{t('wayout.label')}</span>
      <div className="picker" ref={ref}>
        <button
          type="button"
          className={`picker-btn ${current?.unavailable ? 'is-warn' : ''}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen((o) => !o)}
          title={t('wayout.choose')}
        >
          <span className="picker-name">{current?.name ?? t('wayout.gateway')}</span>
          <Chevron size={14} />
        </button>
        {open && (
          <div className="popover is-up" role="listbox" aria-label={t('wayout.choose')}>
            {options.map((o) => (
              <button
                key={o.id || 'gateway'}
                type="button"
                role="option"
                aria-selected={o.id === current?.id}
                className="popover-item wayout-item"
                disabled={o.unavailable}
                onClick={() => {
                  setOpen(false);
                  onSelect(o.id);
                }}
              >
                <span className="wayout-text">
                  <span>{o.name}</span>
                  {(o.hint || o.unavailable) && <span className="wayout-hint">{o.unavailable ? t('wayout.unavailable.short') : o.hint}</span>}
                </span>
                {o.id === current?.id && <Check size={14} className="popover-check" />}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
