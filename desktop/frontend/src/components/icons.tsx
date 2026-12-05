import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement> & { size?: number };

const base = ({ size = 16, ...rest }: P) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  ...rest,
});

/** The Warrener motif: three tunnels arcing into one node (spec §12). */
export function Motif({ size = 24, ...rest }: P) {
  return (
    <svg {...base({ size, ...rest })} viewBox="0 0 64 64" strokeWidth={4.5}>
      <path className="arc arc-1" d="M6 24 C 17 24, 23.5 30, 27 38.5" />
      <path className="arc arc-2" d="M26 7 C 34 15, 33.5 26, 32 36.8" />
      <path className="arc arc-3" d="M58 24 C 47 24, 40.5 30, 37 38.5" />
      <circle className="node" cx="32" cy="44" r="6.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function LogoMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="logo-mark">
      <rect x="2" y="2" width="60" height="60" rx="15" fill="var(--signal)" />
      <g fill="none" stroke="var(--on-signal)" strokeWidth="4.6" strokeLinecap="round">
        <path d="M11 26 C 20 26, 25 31, 27.6 38.6" opacity="0.8" />
        <path d="M27.5 11 C 34 17.5, 33.6 27, 32 36.6" />
        <path d="M53 26 C 44 26, 39 31, 36.4 38.6" opacity="0.8" />
      </g>
      <circle cx="32" cy="44" r="6.6" fill="var(--on-signal)" />
    </svg>
  );
}

export const Gear = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z" />
    <path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l1.9-1.5-1.9-3.3-2.3.9a7.5 7.5 0 0 0-2.6-1.5L14.2 2.7h-3.8l-.4 2.4a7.5 7.5 0 0 0-2.6 1.5l-2.3-.9L3.2 9l1.9 1.5a7.6 7.6 0 0 0 0 3L3.2 15l1.9 3.3 2.3-.9a7.5 7.5 0 0 0 2.6 1.5l.4 2.4h3.8l.4-2.4a7.5 7.5 0 0 0 2.6-1.5l2.3.9 1.9-3.3-1.9-1.5Z" />
  </svg>
);

export const Download = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 4v11" />
    <path d="M7 10.5l5 5 5-5" />
    <path d="M5 19.5h14" />
  </svg>
);

export const Copy = (p: P) => (
  <svg {...base(p)}>
    <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
    <path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
  </svg>
);

export const Check = (p: P) => (
  <svg {...base(p)}>
    <path d="M5 12.5l4.2 4.2L19 7" />
  </svg>
);

export const Chevron = (p: P) => (
  <svg {...base(p)}>
    <path d="M7 10l5 5 5-5" />
  </svg>
);

export const ArrowLeft = (p: P) => (
  <svg {...base(p)}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </svg>
);

export const External = (p: P) => (
  <svg {...base(p)}>
    <path d="M14 4h6v6M20 4l-8.5 8.5M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
  </svg>
);

export const Alert = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" />
    <path d="M12 10v4M12 17.2v.1" />
  </svg>
);

export const Close = (p: P) => (
  <svg {...base(p)}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
);

export const Down = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 5v14M6.5 13.5 12 19l5.5-5.5" />
  </svg>
);

export const Up = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 19V5M6.5 10.5 12 5l5.5 5.5" />
  </svg>
);

export const Subnet = (p: P) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4" width="17" height="6" rx="1.5" />
    <rect x="3.5" y="14" width="17" height="6" rx="1.5" />
    <path d="M7 7h.1M7 17h.1" />
  </svg>
);

export const Host = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M12 3v3M12 18v3M3 12h3M18 12h3" />
  </svg>
);

export const Globe = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.3 2.4 3.4 5.2 3.4 8.5s-1.1 6.1-3.4 8.5c-2.3-2.4-3.4-5.2-3.4-8.5s1.1-6.1 3.4-8.5Z" />
  </svg>
);
