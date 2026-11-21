import type { Phase } from '../lib/phase';
import { Motif } from './icons';

const R = 92; // ring radius in a 200×200 box

interface Props {
  phase: Phase;
  /** Session left, 0..1, null = no session ring */
  fraction: number | null;
  /** Changes on every new WireGuard handshake → emits a soft pulse ring. */
  pulseKey?: string | null;
  label: string;
  ringLabel?: string;
  disabled?: boolean;
  onClick(): void;
}

/**
 * The big connect switch. The outer ring is the session ring: it drains until expiresAt.
 * The core carries the Warrener motif whose arcs light up in sequence while the handshake runs
 * (connecting → the tunnels converge on the node) and stay lit when connected.
 */
export function ConnectToggle({ phase, fraction, pulseKey, label, ringLabel, disabled, onClick }: Props) {
  const showSession = fraction !== null && (phase === 'connected' || phase === 'expiring' || phase === 'expired');
  const offset = 100 - Math.max(0, Math.min(1, fraction ?? 0)) * 100;
  return (
    <div className="toggle-wrap" data-phase={phase}>
      <svg className="ring" viewBox="0 0 200 200" aria-hidden={!showSession} role={showSession ? 'img' : undefined} aria-label={showSession ? ringLabel : undefined}>
        <circle className="ring-track" cx="100" cy="100" r={R} />
        {showSession && fraction! > 0 && (
          <circle className="ring-session" cx="100" cy="100" r={R} pathLength={100} strokeDasharray="100 100" strokeDashoffset={offset} transform="rotate(-90 100 100)" />
        )}
        {showSession && fraction! > 0 && fraction! < 0.995 && <RingTip fraction={fraction!} />}
      </svg>
      <div className="ring-spinner" aria-hidden="true">
        <svg viewBox="0 0 200 200">
          <circle cx="100" cy="100" r={R} pathLength={100} strokeDasharray="14 86" />
        </svg>
      </div>
      {pulseKey && (phase === 'connected' || phase === 'expiring') && <span key={pulseKey} className="pulse" aria-hidden="true" />}
      <button type="button" className="toggle" aria-label={label} title={label} aria-pressed={phase === 'connected' || phase === 'expiring'} disabled={disabled} onClick={onClick}>
        <Motif size={64} className="toggle-motif" />
      </button>
    </div>
  );
}

/** A small dot at the draining end of the session ring. */
function RingTip({ fraction }: { fraction: number }) {
  const a = -Math.PI / 2 + fraction * 2 * Math.PI;
  return <circle className="ring-tip" cx={100 + R * Math.cos(a)} cy={100 + R * Math.sin(a)} r="3.2" />;
}
