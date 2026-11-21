import { useId } from 'react';

/** The mark: a node with three arcs flowing into it (tunnels meeting in the burrow). */
export function LogoMark({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" className={className} aria-hidden>
      <g stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
        <path d="M5 7.5c6.5 0 10.5 3.2 14 8.5" opacity="0.6" />
        <path d="M4 16h15" />
        <path d="M5 24.5c6.5 0 10.5-3.2 14-8.5" opacity="0.6" />
      </g>
      <circle cx="22.5" cy="16" r="4.2" fill="currentColor" />
    </svg>
  );
}

export function Logo({ size = 22 }: { size?: number }) {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 9, color: 'var(--text)' }}>
      <LogoMark size={size} className="wrn-logo-mark" />
      <span style={{ fontWeight: 660, fontSize: size * 0.72, letterSpacing: '-0.02em' }}>warrener</span>
    </span>
  );
}

/** Empty-state illustration built from the tunnel motif: three curved lines converging into a node. */
export function TunnelArt({ className }: { className?: string }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg width="120" height="64" viewBox="0 0 120 64" fill="none" className={className} aria-hidden>
      <defs>
        <linearGradient id={`g${id}`} x1="0" x2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0.9" />
        </linearGradient>
      </defs>
      <g stroke={`url(#g${id})`} strokeWidth="2" strokeLinecap="round">
        <path d="M6 10c34 0 52 8 74 22" />
        <path d="M2 32h78" />
        <path d="M6 54c34 0 52-8 74-22" />
      </g>
      <g stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.5" strokeDasharray="2 5" strokeLinecap="round">
        <path d="M96 32h22" />
      </g>
      <circle cx="86" cy="32" r="7" fill="currentColor" fillOpacity="0.16" />
      <circle cx="86" cy="32" r="4" fill="currentColor" />
    </svg>
  );
}
