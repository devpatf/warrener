import { useMemo, useState } from 'react';
import type { Resource } from '../../api/types';
import { useT } from '../../i18n';
import { AddressChip, Badge, CopyButton } from '../../ui/bits';
import { ServiceChip } from '../access/selectors';
import s from './resourceMap.module.css';

/** Resources merged by host: several policies may grant the same host different services. */
export function mergeResources(items: Resource[]): Resource[] {
  const byKey = new Map<string, Resource>();
  for (const r of items) {
    const key = `${r.via}|${r.address}|${r.name}`;
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, { ...r, services: [...r.services] });
    else {
      const seen = new Set(prev.services.map((x) => JSON.stringify(x)));
      for (const svc of r.services) if (!seen.has(JSON.stringify(svc))) prev.services.push(svc);
    }
  }
  return [...byKey.values()].sort((a, b) => (a.via === b.via ? a.name.localeCompare(b.name) : a.via === 'peer' ? -1 : 1));
}

interface Placed {
  r: Resource;
  x: number;
  y: number;
  angle: number;
  ring: number;
}

const W = 860;
const H = 560;
const CX = W / 2;
const CY = H / 2;

/** Hosts on the inner ring(s), subnets on the outer one; evenly spread, starting at the top. */
function layout(items: Resource[]): Placed[] {
  const hosts = items.filter((r) => r.via !== 'route');
  const nets = items.filter((r) => r.via === 'route');
  const rings: Resource[][] = [];
  const perRing = 16;
  for (let i = 0; i < hosts.length; i += perRing) rings.push(hosts.slice(i, i + perRing));
  if (nets.length) rings.push(nets);
  const radii = rings.length === 1 ? [190] : rings.length === 2 ? [150, 230] : rings.map((_, i) => 120 + (i * 125) / (rings.length - 1));
  const out: Placed[] = [];
  rings.forEach((ring, ri) => {
    const offset = ri % 2 ? Math.PI / ring.length : 0; // stagger neighbouring rings
    ring.forEach((r, i) => {
      const angle = -Math.PI / 2 + offset + (2 * Math.PI * i) / ring.length;
      const rad = radii[ri];
      out.push({ r, angle, ring: ri, x: CX + rad * Math.cos(angle), y: CY + rad * Math.sin(angle) * 0.86 });
    });
  });
  return out;
}

const clip = (t: string, n = 22) => (t.length > n ? t.slice(0, n - 1) + '…' : t);

/** Who can be reached: the user in the middle, every host and subnet the policies allow around them. */
export function ResourceMap({ items }: { items: Resource[] }) {
  const t = useT();
  const r = t.member.resources;
  const merged = useMemo(() => mergeResources(items), [items]);
  const placed = useMemo(() => layout(merged), [merged]);
  const [sel, setSel] = useState<number | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const selected = sel !== null ? placed[sel]?.r : undefined;
  const dense = placed.length > 28; // labels on demand only

  return (
    <div className={s.wrap}>
      <svg className={s.map} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={r.mapLabel(merged.length)}>
        <defs>
          <radialGradient id="rm-halo">
            <stop offset="0" stopColor="var(--signal)" stopOpacity="0.18" />
            <stop offset="1" stopColor="var(--signal)" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx={CX} cy={CY} r={110} fill="url(#rm-halo)" />
        {placed.map((p, i) => (
          <line
            key={`e${i}`}
            x1={CX}
            y1={CY}
            x2={p.x}
            y2={p.y}
            className={s.edge}
            data-via={p.r.via}
            data-active={sel === i || hover === i || undefined}
          />
        ))}
        <g className={s.me}>
          <circle cx={CX} cy={CY} r={30} />
          <path d={`M${CX} ${CY - 9}a6 6 0 1 1 0 .01M${CX - 12} ${CY + 14}c2-8 22-8 24 0`} className={s.meGlyph} />
          <text x={CX} y={CY + 50} textAnchor="middle" className={s.meLabel}>
            {r.you}
          </text>
        </g>
        {placed.map((p, i) => {
          const right = Math.cos(p.angle) >= 0.15;
          const left = Math.cos(p.angle) <= -0.15;
          const anchor = right ? 'start' : left ? 'end' : 'middle';
          const lx = p.x + (right ? 22 : left ? -22 : 0);
          const ly = p.y + (right || left ? 4 : Math.sin(p.angle) > 0 ? 34 : -26);
          const showLabel = !dense || sel === i || hover === i;
          return (
            <g
              key={`n${i}`}
              className={s.node}
              data-via={p.r.via}
              data-active={sel === i || undefined}
              tabIndex={0}
              role="button"
              aria-label={`${p.r.name} ${p.r.dnsName ?? p.r.address}`}
              onClick={() => setSel(sel === i ? null : i)}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setSel(sel === i ? null : i))}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
            >
              {p.r.via === 'route' ? (
                <rect x={p.x - 16} y={p.y - 16} width={32} height={32} rx={9} />
              ) : (
                <circle cx={p.x} cy={p.y} r={16} />
              )}
              {p.r.via === 'route' ? (
                <path d={`M${p.x - 7} ${p.y - 3}h14M${p.x - 7} ${p.y + 3}h14M${p.x - 3} ${p.y - 8}v16M${p.x + 3} ${p.y - 8}v16`} className={s.glyph} />
              ) : (
                <path d={`M${p.x - 7} ${p.y - 6}h14v9h-14zM${p.x - 3} ${p.y + 7}h6`} className={s.glyph} />
              )}
              {showLabel && (
                <text x={lx} y={ly} textAnchor={anchor} className={s.label}>
                  {clip(p.r.name, placed.length > 10 ? 15 : 22)}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      <div className={s.legend}>
        <span className={s.legendItem}>
          <span className={s.dotHost} /> {r.via.peer}
        </span>
        <span className={s.legendItem}>
          <span className={s.dotNet} /> {r.via.route}
        </span>
        <span className={s.hint}>{r.mapHint}</span>
      </div>

      {selected && (
        <div className={s.detail}>
          <div className={s.detailHead}>
            <span className={s.detailName}>{selected.name}</span>
            <Badge tone="outline">{r.via[selected.via]}</Badge>
          </div>
          <div className={s.detailRow}>
            {selected.dnsName && (
              <span className={s.dns}>
                <code>{selected.dnsName}</code>
                <CopyButton value={selected.dnsName} />
              </span>
            )}
            <AddressChip value={selected.address} />
          </div>
          <div className={s.services}>
            <span className={s.servicesLabel}>{r.cols.services}</span>
            {selected.services.map((svc, j) => (
              <ServiceChip key={j} svc={svc} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
