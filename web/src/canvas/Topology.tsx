import { useEffect, useRef, useState } from 'react';
import { handshakeBus, routeApprovedBus } from '../core/bus';
import { formatRate } from '../core/format';
import { prefersReducedMotion } from '../core/motion';
import type { FlowEnd, NetworkColor, Route, TopologyFlow, TopologyPeer, TopologySegment } from '../api/types';
import { bendControl, createPalette, easeOut, qPoint, startLoop } from './loop';
import s from './topology.module.css';

export interface TopologyLabels {
  gateway: string;
  offline: string;
  rx: string;
  tx: string;
  route: string;
  mesh: string;
  meshHint: (seg: string) => string;
  allowedBy: string;
  peers: (n: number) => string;
  mayReach: string;
  reachableFrom: string;
}

interface Props {
  networks: { id: string; name: string; color: NetworkColor }[];
  segments?: TopologySegment[];
  peers: TopologyPeer[];
  flows?: TopologyFlow[];
  routes?: Route[];
  gatewayName?: string;
  gatewayOnline?: boolean;
  onSelect?: (peerId: string) => void;
  /** flow key (see flowKey) highlighted from outside, e.g. the "allowed connections" list */
  activeFlow?: string | null;
  onFlowHover?: (key: string | null) => void;
  labels: TopologyLabels;
}

export const endKey = (e: FlowEnd) => `${e.kind}:${e.id}`;
export const flowKey = (f: TopologyFlow) => `${endKey(f.from)}>${endKey(f.to)}`;

interface Sector {
  key: string;
  seg?: TopologySegment;
  netName: string;
  name: string;
  cidr?: string;
  color: string;
  a0: number;
  a1: number;
  mid: number;
  count: number;
  mesh: TopologyFlow | null;
  /** label anchor (centre) and box; null = only on hover */
  label: { x: number; y: number; box: Box } | null;
}
interface Laid {
  peer: TopologyPeer;
  sector: Sector;
  x: number;
  y: number;
  angle: number;
  color: string;
  bend: number;
  /** 0..1 appearance progress for nodes added after first paint */
  born: number;
  /** collision-free label placement relative to the node; null = only on hover */
  label: LabelSpot | null;
}
interface LabelSpot {
  dx: number;
  dy: number;
  align: CanvasTextAlign;
  text: string;
}
interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface Edge {
  flow: TopologyFlow;
  key: string;
  x0: number;
  y0: number;
  qx: number;
  qy: number;
  x1: number;
  y1: number;
  color: string;
}
interface Packet {
  peerId: string;
  t: number;
  out: boolean; // gateway → peer
}
interface Pulse {
  peerId: string;
  t: number;
}
interface Sat {
  route: Route;
  born: number;
  x: number;
  y: number;
}
type HoverState =
  | { kind: 'peer'; peer: TopologyPeer; x: number; y: number }
  | { kind: 'flow'; flow: TopologyFlow; x: number; y: number }
  | { kind: 'sector'; sector: Sector; x: number; y: number };

const GAP_NET = 0.24; // radians between networks
const GAP_SEG = 0.1; // radians between segments of the same network
const MIN_SPAN = 0.42; // a lone peer still gets room for its segment label
const LABEL_FONT = 11;
const LABEL_H = 14;
const LABEL_MAX_W = 132;

const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

/** Text box for a label anchored at (x, y) with the given alignment (vertically centred). */
function boxAt(x: number, y: number, w: number, align: CanvasTextAlign): Box {
  const x0 = align === 'left' ? x : align === 'right' ? x - w : x - w / 2;
  return { x0: x0 - 2, y0: y - LABEL_H / 2, x1: x0 + w + 2, y1: y + LABEL_H / 2 };
}

/** Shorten a name with an ellipsis so it fits maxW. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number): [string, number] {
  let w = ctx.measureText(text).width;
  if (w <= maxW) return [text, w];
  let t = text;
  while (t.length > 1 && w > maxW) {
    t = t.slice(0, -1);
    w = ctx.measureText(t + '…').width;
  }
  return [t + '…', w];
}

/**
 * Greedy, collision-aware label placement: busiest/online peers first, each tries the radial spot,
 * a farther radial spot (clear of route satellites), then above/below the node. A label that fits
 * nowhere is hidden and shown on hover — crowded rings stay calm instead of overprinting.
 */
function placeLabels(ctx: CanvasRenderingContext2D, laid: Laid[], obstacles: Box[], routers: Set<string>, W: number, H: number) {
  const placed: Box[] = [...obstacles];
  for (const l of laid) {
    const r = (l.peer.kind === 'machine' ? 5 : 4) + 3;
    placed.push({ x0: l.x - r, y0: l.y - r, x1: l.x + r, y1: l.y + r });
  }
  const order = [...laid].sort(
    (a, b) => Number(b.peer.online) - Number(a.peer.online) || b.peer.rxRate + b.peer.txRate - (a.peer.rxRate + a.peer.txRate) || a.peer.name.localeCompare(b.peer.name),
  );
  for (const l of order) {
    const [text, w] = fitText(ctx, l.peer.name, LABEL_MAX_W);
    const r = l.peer.kind === 'machine' ? 5 : 4;
    const cos = Math.cos(l.angle);
    const sin = Math.sin(l.angle);
    const side: CanvasTextAlign = cos >= 0 ? 'left' : 'right';
    // all spots stay next to the node so a label never reads as belonging to a neighbour;
    // only routers get the far spot, beyond their route satellites
    const cands: LabelSpot[] = [
      { dx: cos * (r + 7), dy: sin * (r + 7), align: side, text },
      ...(routers.has(l.peer.id) ? [{ dx: cos * (r + 40), dy: sin * (r + 40), align: side, text }] : []),
      { dx: cos * (r + 7), dy: sin * (r + 7) - LABEL_H * 0.8, align: side, text },
      { dx: cos * (r + 7), dy: sin * (r + 7) + LABEL_H * 0.8, align: side, text },
      { dx: 0, dy: -(r + 10), align: 'center', text },
      { dx: 0, dy: r + 10, align: 'center', text },
    ];
    l.label = null;
    for (const c of cands) {
      const b = boxAt(l.x + c.dx, l.y + c.dy, w, c.align);
      if (b.x0 < 2 || b.y0 < 2 || b.x1 > W - 2 || b.y1 > H - 2) continue;
      if (placed.some((p) => overlaps(p, b))) continue;
      placed.push(b);
      l.label = c;
      break;
    }
  }
}

/** packets per second on one direction of a tunnel, from bytes/s (log scale, calm). */
function pps(rate: number): number {
  if (rate <= 500) return 0;
  return Math.min(3.2, (Math.log10(rate) - 2.7) * 0.75);
}

/** Angular spans proportional to peer count, but never below MIN_SPAN (if there is room). */
function spans(counts: number[], usable: number): number[] {
  const total = counts.reduce((a, b) => a + b, 0) || 1;
  let out = counts.map((c) => (usable * c) / total);
  if (MIN_SPAN * counts.length >= usable) return counts.map(() => usable / counts.length);
  for (let i = 0; i < 4; i++) {
    const small = out.map((v) => v < MIN_SPAN);
    const fixed = small.filter(Boolean).length * MIN_SPAN;
    const restCount = counts.reduce((a, c, j) => a + (small[j] ? 0 : c), 0) || 1;
    out = counts.map((c, j) => (small[j] ? MIN_SPAN : ((usable - fixed) * c) / restCount));
  }
  return out;
}

/** Distance from point to a quadratic curve (sampled). */
function curveDistance(e: Edge, x: number, y: number): [number, number, number] {
  let best = Infinity;
  let bx = 0;
  let by = 0;
  for (let i = 0; i <= 24; i++) {
    const [px, py] = qPoint(e.x0, e.y0, e.qx, e.qy, e.x1, e.y1, i / 24);
    const d = (px - x) ** 2 + (py - y) ** 2;
    if (d < best) {
      best = d;
      bx = px;
      by = py;
    }
  }
  return [Math.sqrt(best), bx, by];
}

function arrowHead(ctx: CanvasRenderingContext2D, e: Edge, size: number) {
  // tangent of the quadratic at t=1 is (end - control)
  const ang = Math.atan2(e.y1 - e.qy, e.x1 - e.qx);
  ctx.beginPath();
  ctx.moveTo(e.x1, e.y1);
  ctx.lineTo(e.x1 - Math.cos(ang - 0.42) * size, e.y1 - Math.sin(ang - 0.42) * size);
  ctx.lineTo(e.x1 - Math.cos(ang + 0.42) * size, e.y1 - Math.sin(ang + 0.42) * size);
  ctx.closePath();
  ctx.fill();
}

/** Small circular arrow: the "mesh" mark next to a segment label. */
function meshMark(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath();
  ctx.arc(x, y, r, -Math.PI * 0.35, Math.PI * 1.35);
  ctx.stroke();
  const ex = x + Math.cos(-Math.PI * 0.35) * r;
  const ey = y + Math.sin(-Math.PI * 0.35) * r;
  ctx.beginPath();
  ctx.moveTo(ex + 2.6, ey - 0.6);
  ctx.lineTo(ex, ey);
  ctx.lineTo(ex - 0.2, ey - 2.8);
  ctx.stroke();
}

/**
 * Live topology: gateway in the centre, peers on a ring grouped into segment sectors (network colour).
 * Each sector carries a quiet arc band with its name and CIDR; directed flow edges between bands show
 * who may open connections to whom (one-way, two-way, or a mesh mark for intra-segment access).
 * Packet density ∝ current traffic, offline peers fade, handshakes send a ring, approved routes snap in.
 * Canvas; paused while hidden; static (line weight encodes traffic, arrows only) under reduced motion.
 */
export function Topology({
  networks,
  segments = [],
  peers,
  flows = [],
  routes = [],
  gatewayName = 'gateway',
  gatewayOnline = true,
  onSelect,
  activeFlow = null,
  onFlowHover,
  labels,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<HoverState | null>(null);
  const data = useRef({ networks, segments, peers, flows, routes, gatewayName, gatewayOnline, activeFlow });
  const api = useRef<{ invalidate: () => void; relayout: () => void } | null>(null);
  const hoverKey = useRef<string | null>(null);
  const select = useRef(onSelect);
  select.current = onSelect;
  const flowHover = useRef(onFlowHover);
  flowHover.current = onFlowHover;
  const labelsRef = useRef(labels);
  labelsRef.current = labels;

  useEffect(() => {
    data.current = { networks, segments, peers, flows, routes, gatewayName, gatewayOnline, activeFlow };
    api.current?.relayout();
  }, [networks, segments, peers, flows, routes, gatewayName, gatewayOnline, activeFlow]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const pal = createPalette();
    let laid: Laid[] = [];
    let sectors: Sector[] = [];
    let edges: Edge[] = [];
    const byId = new Map<string, Laid>();
    const sectorByKey = new Map<string, Sector>();
    const known = new Set<string>();
    let first = true;
    const packets: Packet[] = [];
    const pulses: Pulse[] = [];
    const sats = new Map<string, Sat>();
    const acc = new Map<string, number>();
    let cx = 0;
    let cy = 0;
    let R = 0;
    let Rb = 0;
    let W = 0;
    let H = 0;
    let time = 0;
    const font = (weight: number, size: number, mono = false) =>
      `${weight} ${size}px ${mono ? getComputedStyle(document.documentElement).getPropertyValue('--font-mono') : getComputedStyle(document.body).fontFamily}`;

    const satPos = (l: Laid, idx: number, d: number): [number, number] => {
      const ang = l.angle + (idx - 0.5) * 0.18;
      return [l.x + Math.cos(ang) * d, l.y + Math.sin(ang) * d];
    };

    /** where a flow attaches: the inner edge of a sector band (at a spread angle), or a route satellite */
    const anchor = (e: FlowEnd, angle?: number): [number, number, string] | null => {
      if (e.kind === 'route') {
        const sat = sats.get(e.id);
        const l = sat && byId.get(sat.route.peerId);
        return sat && l ? [sat.x, sat.y, l.color] : null;
      }
      const sec = sectorByKey.get(e.id);
      if (!sec) return null;
      const r = Rb - 5;
      const a = angle ?? sec.mid;
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r, sec.color];
    };
    const endAngle = (e: FlowEnd): number | null => {
      if (e.kind === 'segment') return sectorByKey.get(e.id)?.mid ?? null;
      const sat = sats.get(e.id);
      return sat ? Math.atan2(sat.y - cy, sat.x - cx) : null;
    };
    const norm = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

    const layout = () => {
      const { networks: nets, segments: segs, peers: ps, routes: rs, flows: fs } = data.current;
      cx = W / 2;
      cy = H / 2;
      const wide = W >= 520;
      R = Math.max(40, wide ? Math.min(W * 0.34, H * 0.38) : Math.min(W * 0.36, H * 0.42));
      Rb = R * 0.56;
      const segById = new Map(segs.map((x) => [x.id, x]));
      const segOrder = new Map(segs.map((x, i) => [x.id, i]));
      const netOrder = new Map(nets.map((n, i) => [n.id, i]));
      const keyOf = (p: TopologyPeer) => (p.segmentId && segById.has(p.segmentId) ? p.segmentId : `net:${p.networkId}`);

      // sectors: one per segment that has peers (falls back to one per network for older servers)
      const groups = new Map<string, TopologyPeer[]>();
      for (const p of ps) {
        const k = keyOf(p);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(p);
      }
      const keys = [...groups.keys()].sort((a, b) => {
        const na = groups.get(a)![0].networkId;
        const nb = groups.get(b)![0].networkId;
        return (netOrder.get(na) ?? 99) - (netOrder.get(nb) ?? 99) || (segOrder.get(a) ?? 99) - (segOrder.get(b) ?? 99);
      });
      const sameNet = (x: string, y: string) => groups.get(x)![0].networkId === groups.get(y)![0].networkId;
      const gaps = keys.map((k, i) => (keys.length === 1 ? GAP_NET : sameNet(keys[(i - 1 + keys.length) % keys.length], k) ? GAP_SEG : GAP_NET));
      const sp = spans(
        keys.map((k) => groups.get(k)!.length),
        Math.PI * 2 - gaps.reduce((x, y) => x + y, 0),
      );
      const next: Laid[] = [];
      const nextSectors: Sector[] = [];
      let a = -Math.PI / 2 + gaps[0] / 2;
      keys.forEach((k, i) => {
        const items = groups.get(k)!.sort((x, y) => x.name.localeCompare(y.name));
        const net = nets.find((n) => n.id === items[0].networkId);
        const seg = segById.get(k);
        if (i > 0) a += gaps[i];
        const span = sp[i];
        const color = pal.get(`--net-${net?.color ?? 'slate'}`);
        const sector: Sector = {
          key: k,
          seg,
          netName: net?.name ?? '',
          name: seg?.name ?? net?.name ?? '',
          cidr: seg?.ipv4Cidr,
          color,
          a0: a,
          a1: a + span,
          mid: a + span / 2,
          count: items.length,
          mesh: fs.find((f) => f.from.kind === 'segment' && f.from.id === k && f.to.kind === 'segment' && f.to.id === k) ?? null,
          label: null,
        };
        nextSectors.push(sector);
        const step = span / items.length;
        items.forEach((p, j) => {
          const angle = a + step * (j + 0.5);
          const stagger = ps.length > 26 && items.length > 6 ? (j % 2 ? 0.86 : 1) : 1;
          const r = R * stagger;
          const prevL = byId.get(p.id);
          next.push({
            peer: p,
            sector,
            angle,
            x: cx + Math.cos(angle) * r,
            y: cy + Math.sin(angle) * r,
            color,
            bend: 0.1 * (j % 2 ? 1 : -1) * 0.6 + 0.06,
            born: prevL ? prevL.born : first || known.has(p.id) ? 1 : 0,
            label: null,
          });
          known.add(p.id);
        });
        a += span;
      });
      laid = next;
      sectors = nextSectors;
      byId.clear();
      for (const l of laid) byId.set(l.peer.id, l);
      sectorByKey.clear();
      for (const sec of sectors) sectorByKey.set(sec.key, sec);

      // routes: approved ones become satellites
      const live = new Set<string>();
      for (const r of rs) {
        if (r.status !== 'approved' || !byId.has(r.peerId)) continue;
        live.add(r.id);
        if (!sats.has(r.id)) sats.set(r.id, { route: r, born: first ? 1 : 0, x: 0, y: 0 });
        else sats.get(r.id)!.route = r;
      }
      for (const id of [...sats.keys()]) if (!live.has(id)) sats.delete(id);
      for (const sat of sats.values()) {
        const l = byId.get(sat.route.peerId)!;
        const idx = [...sats.values()].filter((x) => x.route.peerId === l.peer.id).indexOf(sat);
        [sat.x, sat.y] = satPos(l, idx, 30);
      }

      // flow edges between different ends (a mesh is a mark on the sector label instead).
      // Each end attaches to the part of its band nearest to the partner, so neighbouring segments
      // get short, legible arcs instead of chords through the hub; ends sharing a band are spread.
      const raw = fs.filter((f) => endKey(f.from) !== endKey(f.to) && endAngle(f.from) != null && endAngle(f.to) != null);
      const attach = new Map<string, { slot: string; want: number }[]>();
      raw.forEach((f, i) => {
        for (const [side, self, other] of [
          ['from', f.from, f.to],
          ['to', f.to, f.from],
        ] as const) {
          if (self.kind !== 'segment') continue;
          const sec = sectorByKey.get(self.id)!;
          const pad = Math.min(0.17, (sec.a1 - sec.a0) / 4);
          // partner direction, unwrapped next to this sector, clamped into the band
          const rel = norm(endAngle(other)! - sec.mid);
          const want = Math.max(sec.a0 + pad, Math.min(sec.a1 - pad, sec.mid + rel));
          if (!attach.has(sec.key)) attach.set(sec.key, []);
          attach.get(sec.key)!.push({ slot: `${i}:${side}`, want });
        }
      });
      const slotAngle = new Map<string, number>();
      for (const [k, list] of attach) {
        const sec = sectorByKey.get(k)!;
        const pad = Math.min(0.17, (sec.a1 - sec.a0) / 4);
        list.sort((x, y) => x.want - y.want);
        const sep = Math.min(0.08, (sec.a1 - sec.a0 - 2 * pad) / Math.max(1, list.length));
        // sweep forward to keep a minimum separation, then shift back if we ran past the band end
        const out = list.map((x) => x.want);
        for (let j = 1; j < out.length; j++) out[j] = Math.max(out[j], out[j - 1] + sep);
        const over = out.length ? out[out.length - 1] - (sec.a1 - pad) : 0;
        if (over > 0) for (let j = 0; j < out.length; j++) out[j] = Math.max(sec.a0 + pad, out[j] - over);
        list.forEach((x, j) => slotAngle.set(x.slot, out[j]));
      }
      edges = [];
      raw.forEach((f, i) => {
        const A = anchor(f.from, slotAngle.get(`${i}:from`));
        const B = anchor(f.to, slotAngle.get(`${i}:to`));
        if (!A || !B) return;
        const [x0, y0, color] = A;
        const [x1, y1] = B;
        const mx = (x0 + x1) / 2;
        const my = (y0 + y1) / 2;
        const len = Math.hypot(x1 - x0, y1 - y0) || 1;
        // bow the curve inwards (traffic passes the gateway): neighbours get a clear U, opposite
        // segments a gentle arc; a sideways offset by direction keeps two-way pairs apart
        const toC = Math.hypot(cx - mx, cy - my) || 1;
        const depth = Math.min(toC * 0.8, Math.max(48, toC * 0.45));
        const px = (-(y1 - y0) / len) * len * 0.12;
        const py = ((x1 - x0) / len) * len * 0.12;
        const qx = mx + ((cx - mx) / toC) * depth + px;
        const qy = my + ((cy - my) / toC) * depth + py;
        // stop short of the target band so the arrowhead stays visible
        const back = 3;
        const dl = Math.hypot(x1 - qx, y1 - qy) || 1;
        edges.push({ flow: f, key: flowKey(f), x0, y0, qx, qy, x1: x1 - ((x1 - qx) / dl) * back, y1: y1 - ((y1 - qy) / dl) * back, color });
      });

      const ctx = canvas.getContext('2d');
      if (ctx) {
        // segment labels: just outside their band, collision-checked against each other and the hub
        const segObstacles: Box[] = [{ x0: cx - 30, y0: cy - 30, x1: cx + 30, y1: cy + 40 }];
        for (const l of laid) segObstacles.push({ x0: l.x - 9, y0: l.y - 9, x1: l.x + 9, y1: l.y + 9 });
        for (const sat of sats.values()) segObstacles.push({ x0: sat.x - 7, y0: sat.y - 7, x1: sat.x + 7, y1: sat.y + 7 });
        for (const sec of sectors) {
          sec.label = null;
          if (!sec.name) continue;
          ctx.font = font(600, 11);
          const nameW = ctx.measureText(sec.name).width + (sec.mesh ? 14 : 0);
          ctx.font = font(500, 10, true);
          const cidrW = sec.cidr ? ctx.measureText(sec.cidr).width : 0;
          const w = Math.max(nameW, cidrW);
          const h = sec.cidr ? 26 : 14;
          // beside the band first (outside, then inside towards the hub), then nudged along it
          const cands: [number, number][] = [];
          for (const off of [16 + h / 2, -(12 + h / 2), 32 + h / 2])
            for (const shift of [0, -(w / 2 + 10), w / 2 + 10, -(w + 16), w + 16]) cands.push([Rb + off, shift]);
          for (const [r, shift] of cands) {
            const tx = -Math.sin(sec.mid);
            const ty = Math.cos(sec.mid);
            const x = cx + Math.cos(sec.mid) * r + tx * shift;
            const y = cy + Math.sin(sec.mid) * r + ty * shift;
            const box = { x0: x - w / 2 - 3, y0: y - h / 2 - 2, x1: x + w / 2 + 3, y1: y + h / 2 + 2 };
            if (box.x0 < 2 || box.y0 < 2 || box.x1 > W - 2 || box.y1 > H - 2) continue;
            if (segObstacles.some((o) => overlaps(o, box))) continue;
            segObstacles.push(box);
            sec.label = { x, y, box };
            break;
          }
        }

        // peer labels: avoid other labels, nodes, route satellites, segment labels and the gateway caption
        const obstacles: Box[] = [{ x0: cx - 60, y0: cy - 30, x1: cx + 60, y1: cy + 40 }];
        for (const sec of sectors) if (sec.label) obstacles.push(sec.label.box);
        for (const sat of sats.values()) obstacles.push({ x0: sat.x - 6, y0: sat.y - 6, x1: sat.x + 6, y1: sat.y + 6 });
        ctx.font = font(500, LABEL_FONT);
        // narrow cards (phones) stay label-free: names are one tap away in the tooltip
        if (W < 520 || laid.length > 80) for (const l of laid) l.label = null;
        else placeLabels(ctx, laid, obstacles, new Set([...sats.values()].map((x) => x.route.peerId)), W, H);
      }
      first = false;
    };

    const draw = (ctx: CanvasRenderingContext2D, w: number, h: number, dt: number) => {
      time += dt;
      const reduced = prefersReducedMotion() || dt === 0;
      const ink = pal.get('--canvas-ink');
      const signal = pal.get('--signal');
      const surface = pal.get('--surface');
      const hk = hoverKey.current;
      const hovPeer = hk?.startsWith('peer:') ? hk.slice(5) : null;
      const focusFlow = hk?.startsWith('flow:') ? hk.slice(5) : data.current.activeFlow;
      const focusSector = hk?.startsWith('sector:') ? hk.slice(7) : null;
      const flowEnds = focusFlow ? edges.find((e) => e.key === focusFlow)?.flow : undefined;
      const sectorLit = (k: string) =>
        focusSector === k || (!!flowEnds && ((flowEnds.from.kind === 'segment' && flowEnds.from.id === k) || (flowEnds.to.kind === 'segment' && flowEnds.to.id === k)));
      const anyFocus = !!(focusFlow || focusSector);

      // segment bands
      ctx.lineCap = 'round';
      for (const sec of sectors) {
        const lit = sectorLit(sec.key);
        ctx.save();
        ctx.strokeStyle = sec.color;
        ctx.globalAlpha = lit ? 0.85 : anyFocus ? 0.22 : 0.42;
        ctx.lineWidth = lit ? 4 : 3;
        ctx.beginPath();
        const pad = Math.min(0.03, (sec.a1 - sec.a0) / 6);
        ctx.arc(cx, cy, Rb, sec.a0 + pad, sec.a1 - pad);
        ctx.stroke();
        ctx.restore();
      }

      // tunnels
      for (const l of laid) {
        const on = l.peer.online;
        const [qx, qy] = bendControl(l.x, l.y, cx, cy, l.bend);
        const g = easeOut(Math.min(1, l.born));
        const ex = cx + (l.x - cx) * g;
        const ey = cy + (l.y - cy) * g;
        const rate = l.peer.rxRate + l.peer.txRate;
        ctx.save();
        ctx.strokeStyle = on ? l.color : ink;
        ctx.globalAlpha = ((on ? 0.3 : 0.12) * (hovPeer && hovPeer !== l.peer.id ? 0.45 : 1) + (hovPeer === l.peer.id ? 0.4 : 0)) * (anyFocus ? 0.55 : 1);
        ctx.lineWidth = on ? (prefersReducedMotion() ? 1 + Math.min(3, Math.max(0, Math.log10(rate + 1) - 3)) : 1.25) : 1;
        if (!on) ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(ex, ey);
        ctx.quadraticCurveTo(cx + (qx - cx) * g, cy + (qy - cy) * g, cx, cy);
        ctx.stroke();
        ctx.restore();
      }

      // flow edges: who may open connections to whom
      for (const e of edges) {
        const lit = focusFlow === e.key || (!!focusSector && (endKey(e.flow.from) === `segment:${focusSector}` || endKey(e.flow.to) === `segment:${focusSector}`));
        const dim = anyFocus && !lit;
        ctx.save();
        ctx.strokeStyle = signal;
        ctx.fillStyle = signal;
        // quiet underlay so the edge reads as one line
        ctx.globalAlpha = dim ? 0.06 : lit ? 0.35 : 0.14;
        ctx.lineWidth = lit ? 2.5 : 1.75;
        ctx.beginPath();
        ctx.moveTo(e.x0, e.y0);
        ctx.quadraticCurveTo(e.qx, e.qy, e.x1, e.y1);
        ctx.stroke();
        // dashes travel from initiator to target (static under reduced motion)
        ctx.globalAlpha = dim ? 0.16 : lit ? 1 : 0.55;
        ctx.lineWidth = lit ? 2 : 1.4;
        ctx.setLineDash([4, 6]);
        ctx.lineDashOffset = reduced ? 0 : -time * 16;
        ctx.beginPath();
        ctx.moveTo(e.x0, e.y0);
        ctx.quadraticCurveTo(e.qx, e.qy, e.x1, e.y1);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = dim ? 0.22 : lit ? 1 : 0.75;
        arrowHead(ctx, e, lit ? 9 : 7.5);
        // a small dot marks the initiating end
        ctx.beginPath();
        ctx.arc(e.x0, e.y0, lit ? 2.6 : 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // route satellites
      for (const sat of sats.values()) {
        const l = byId.get(sat.route.peerId);
        if (!l) continue;
        if (sat.born < 1) sat.born = Math.min(1, sat.born + (dt || 1) / 0.6);
        const k = easeOut(sat.born);
        const sx = l.x + (sat.x - l.x) * k;
        const sy = l.y + (sat.y - l.y) * k;
        ctx.save();
        ctx.globalAlpha = 0.5 * k;
        ctx.strokeStyle = l.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(l.x, l.y);
        ctx.lineTo(sx, sy);
        ctx.stroke();
        ctx.globalAlpha = 0.9 * k;
        ctx.fillStyle = surface;
        ctx.strokeStyle = l.color;
        ctx.lineWidth = 1.4;
        const sz = 6 * (0.6 + 0.4 * k);
        ctx.beginPath();
        ctx.roundRect(sx - sz / 2, sy - sz / 2, sz, sz, 1.5);
        ctx.fill();
        ctx.stroke();
        if (sat.born < 1 && sat.born > 0) {
          ctx.globalAlpha = 0.6 * (1 - sat.born);
          ctx.beginPath();
          ctx.arc(sx, sy, 6 + 16 * sat.born, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      // packets
      if (!reduced) {
        for (const l of laid) {
          if (!l.peer.online || l.born < 1) continue;
          for (const [dir, rate] of [
            ['o', l.peer.rxRate],
            ['i', l.peer.txRate],
          ] as const) {
            const key = l.peer.id + dir;
            const v = (acc.get(key) ?? Math.random()) + dt * pps(rate);
            if (v >= 1) packets.push({ peerId: l.peer.id, t: 0, out: dir === 'o' });
            acc.set(key, v >= 1 ? v - 1 : v);
          }
        }
        for (let i = packets.length - 1; i >= 0; i--) {
          const p = packets[i];
          const l = byId.get(p.peerId);
          p.t += dt / 1.7;
          if (!l || p.t >= 1) {
            packets.splice(i, 1);
            continue;
          }
          const [qx, qy] = bendControl(l.x, l.y, cx, cy, l.bend);
          const tt = p.out ? 1 - p.t : p.t;
          const [px, py] = qPoint(l.x, l.y, qx, qy, cx, cy, tt);
          ctx.globalAlpha = 0.9 * Math.sin(Math.PI * Math.min(1, p.t * 1.05)) * (anyFocus ? 0.5 : 1);
          ctx.fillStyle = l.color;
          ctx.beginPath();
          ctx.arc(px, py, 1.9, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // segment labels (halo keeps them legible above tunnels)
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      for (const sec of sectors) {
        if (!sec.label) continue;
        const lit = sectorLit(sec.key);
        const { x, y } = sec.label;
        const top = sec.cidr ? y - 6 : y;
        ctx.globalAlpha = anyFocus && !lit ? 0.45 : 1;
        ctx.font = font(600, 11);
        const nameW = ctx.measureText(sec.name).width;
        const nx = sec.mesh ? x - 7 : x;
        ctx.strokeStyle = surface;
        ctx.lineWidth = 4;
        ctx.strokeText(sec.name, nx, top);
        ctx.fillStyle = pal.get(lit ? '--text' : '--text-2');
        ctx.fillText(sec.name, nx, top);
        if (sec.mesh) {
          ctx.strokeStyle = signal;
          ctx.lineWidth = 1.4;
          meshMark(ctx, nx + nameW / 2 + 8, top, 3.6);
        }
        if (sec.cidr) {
          ctx.font = font(500, 10, true);
          ctx.strokeStyle = surface;
          ctx.lineWidth = 4;
          ctx.strokeText(sec.cidr, x, y + 7);
          ctx.fillStyle = pal.get('--text-3');
          ctx.fillText(sec.cidr, x, y + 7);
        }
      }

      // nodes
      ctx.font = font(500, LABEL_FONT);
      ctx.textBaseline = 'middle';
      for (const l of laid) {
        if (l.born < 1) l.born = Math.min(1, l.born + (dt || 1) / 0.7);
        const g = easeOut(l.born);
        const x = cx + (l.x - cx) * g;
        const y = cy + (l.y - cy) * g;
        const on = l.peer.online;
        const isHov = hovPeer === l.peer.id;
        const r = (l.peer.kind === 'machine' ? 5 : 4) + (isHov ? 1.5 : 0);
        const faded = anyFocus && !sectorLit(l.sector.key);
        ctx.globalAlpha = (on ? 1 : 0.4) * (faded ? 0.45 : 1);
        ctx.fillStyle = surface;
        ctx.beginPath();
        ctx.arc(x, y, r + 2.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = on ? l.color : 'transparent';
        ctx.strokeStyle = on ? l.color : ink;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        if (l.peer.kind === 'machine') ctx.roundRect(x - r, y - r, r * 2, r * 2, 2);
        else ctx.arc(x, y, r, 0, Math.PI * 2);
        if (on) ctx.fill();
        else ctx.stroke();

        if (l.label && !isHov) {
          ctx.textAlign = l.label.align;
          ctx.globalAlpha = (on ? (hovPeer || faded ? 0.45 : 0.85) : 0.45) * g;
          ctx.fillStyle = pal.get('--text-2');
          ctx.fillText(l.label.text, x + l.label.dx, y + l.label.dy);
        }
        // the hovered peer's name is in the tooltip, so its canvas label steps aside
      }

      // handshake pulses
      for (let i = pulses.length - 1; i >= 0; i--) {
        const p = pulses[i];
        p.t += dt / 1.3;
        const l = byId.get(p.peerId);
        if (!l || p.t >= 1) {
          pulses.splice(i, 1);
          continue;
        }
        ctx.globalAlpha = 0.6 * (1 - p.t);
        ctx.strokeStyle = l.color;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(l.x, l.y, 6 + easeOut(p.t) * 16, 0, Math.PI * 2);
        ctx.stroke();
      }

      // gateway hub
      const gwOn = data.current.gatewayOnline;
      const gcol = gwOn ? signal : pal.get('--error');
      ctx.globalAlpha = 0.1 + (reduced ? 0 : 0.04 * Math.sin(time * 0.8));
      ctx.fillStyle = gcol;
      ctx.beginPath();
      ctx.arc(cx, cy, 28, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.fillStyle = surface;
      ctx.strokeStyle = gcol;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = gcol;
      ctx.beginPath();
      ctx.arc(cx, cy, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.textAlign = 'center';
      ctx.font = font(600, 11);
      ctx.strokeStyle = surface;
      ctx.lineWidth = 4;
      ctx.strokeText(data.current.gatewayName, cx, cy + 32);
      ctx.fillStyle = pal.get('--text-2');
      ctx.fillText(data.current.gatewayName, cx, cy + 32);
      ctx.globalAlpha = 1;
      void w;
      void h;
    };

    const loop = startLoop({
      canvas,
      draw,
      onResize: (w, h) => {
        W = w;
        H = h;
        layout();
      },
      onTheme: () => {
        pal.refresh();
        layout();
      },
    });
    api.current = {
      invalidate: loop.invalidate,
      relayout: () => {
        layout();
        loop.invalidate();
      },
    };

    // label widths depend on the web font; place again once it has loaded
    let alive = true;
    void document.fonts?.ready.then(() => alive && api.current?.relayout());

    const unsubHs = handshakeBus.subscribe((id) => {
      if (!byId.has(id) || prefersReducedMotion()) return;
      pulses.push({ peerId: id, t: 0 });
    });
    const unsubRoute = routeApprovedBus.subscribe(() => loop.invalidate());

    const pick = (e: PointerEvent | MouseEvent): HoverState | null => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      // 1. peers
      let best: Laid | null = null;
      let bd = 16 * 16;
      for (const l of laid) {
        const d = (l.x - mx) ** 2 + (l.y - my) ** 2;
        if (d < bd) {
          bd = d;
          best = l;
        }
      }
      if (best) return { kind: 'peer', peer: best.peer, x: best.x, y: best.y };
      // 2. segment labels and bands
      for (const sec of sectors) {
        const b = sec.label?.box;
        if (b && mx >= b.x0 && mx <= b.x1 && my >= b.y0 && my <= b.y1) return { kind: 'sector', sector: sec, x: (b.x0 + b.x1) / 2, y: b.y0 };
      }
      const dist = Math.hypot(mx - cx, my - cy);
      if (Math.abs(dist - Rb) < 7) {
        const ang = Math.atan2(my - cy, mx - cx);
        for (const sec of sectors) {
          for (const off of [0, Math.PI * 2, -Math.PI * 2]) {
            if (ang + off >= sec.a0 && ang + off <= sec.a1) {
              return { kind: 'sector', sector: sec, x: cx + Math.cos(sec.mid) * Rb, y: cy + Math.sin(sec.mid) * Rb };
            }
          }
        }
      }
      // 3. flow edges
      let be: Edge | null = null;
      let bed = 7;
      let bx = 0;
      let by = 0;
      for (const ed of edges) {
        const [d, px, py] = curveDistance(ed, mx, my);
        if (d < bed) {
          bed = d;
          be = ed;
          bx = px;
          by = py;
        }
      }
      return be ? { kind: 'flow', flow: be.flow, x: bx, y: by } : null;
    };
    const keyOfHover = (h: HoverState | null) =>
      !h ? null : h.kind === 'peer' ? `peer:${h.peer.id}` : h.kind === 'flow' ? `flow:${flowKey(h.flow)}` : `sector:${h.sector.key}`;
    const onMove = (e: PointerEvent) => {
      const h = pick(e);
      const k = keyOfHover(h);
      canvas.style.cursor = h?.kind === 'peer' ? 'pointer' : h ? 'help' : 'default';
      if (k !== hoverKey.current) {
        hoverKey.current = k;
        setHover(h);
        flowHover.current?.(h?.kind === 'flow' ? flowKey(h.flow) : null);
        loop.invalidate();
      }
    };
    const onLeave = () => {
      hoverKey.current = null;
      setHover(null);
      flowHover.current?.(null);
      loop.invalidate();
    };
    const onClick = (e: MouseEvent) => {
      const h = pick(e);
      if (h?.kind === 'peer') select.current?.(h.peer.id);
    };
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('click', onClick);

    return () => {
      alive = false;
      unsubHs();
      unsubRoute();
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('click', onClick);
      loop.dispose();
    };
  }, []);

  const endName = (e: FlowEnd) => {
    if (e.kind === 'route') return routes.find((r) => r.id === e.id)?.cidr ?? labels.route;
    return segments.find((x) => x.id === e.id)?.name ?? '';
  };
  const net = hover?.kind === 'peer' ? networks.find((n) => n.id === hover.peer.networkId) : undefined;
  const seg = hover?.kind === 'peer' && hover.peer.segmentId ? segments.find((x) => x.id === hover.peer.segmentId) : undefined;
  const online = peers.filter((p) => p.online).length;

  let tip: React.ReactNode = null;
  if (hover?.kind === 'peer') {
    tip = (
      <>
        <div className={s.tipTitle}>{hover.peer.name}</div>
        <div className={s.tipSub}>
          {net?.name}
          {seg && ` / ${seg.name}`}
          {!hover.peer.online && ` · ${labels.offline}`}
        </div>
        {hover.peer.online && (
          <div className={s.tipRates}>
            <span>
              ↓ {labels.rx} {formatRate(hover.peer.rxRate)}
            </span>
            <span>
              ↑ {labels.tx} {formatRate(hover.peer.txRate)}
            </span>
          </div>
        )}
      </>
    );
  } else if (hover?.kind === 'flow') {
    tip = (
      <>
        <div className={s.tipTitle}>
          {endName(hover.flow.from)} <span className={s.tipArrow}>→</span> {endName(hover.flow.to)}
        </div>
        <div className={s.tipSub}>{labels.allowedBy}</div>
        <div className={s.tipPolicies}>
          {hover.flow.policies.map((p) => (
            <span key={p.id}>{p.name}</span>
          ))}
        </div>
      </>
    );
  } else if (hover?.kind === 'sector') {
    const sec = hover.sector;
    const k = sec.key;
    const out = flows.filter((f) => f.from.kind === 'segment' && f.from.id === k && endKey(f.to) !== `segment:${k}`);
    const inc = flows.filter((f) => f.to.kind === 'segment' && f.to.id === k && endKey(f.from) !== `segment:${k}`);
    tip = (
      <>
        <div className={s.tipTitle}>
          {sec.name} {sec.cidr && <span className={s.tipMono}>{sec.cidr}</span>}
        </div>
        <div className={s.tipSub}>
          {sec.netName} · {labels.peers(sec.count)}
        </div>
        {sec.mesh && (
          <div className={s.tipLine}>
            ↻ {labels.meshHint(sec.name)} · <span className={s.tipMono}>{sec.mesh.policies.map((p) => p.name).join(', ')}</span>
          </div>
        )}
        {out.length > 0 && (
          <div className={s.tipLine}>
            → {labels.mayReach} {out.map((f) => endName(f.to)).join(', ')}
          </div>
        )}
        {inc.length > 0 && (
          <div className={s.tipLine}>
            ← {labels.reachableFrom} {inc.map((f) => endName(f.from)).join(', ')}
          </div>
        )}
      </>
    );
  }

  return (
    <div className={s.wrap} ref={wrapRef}>
      <canvas ref={canvasRef} className={s.canvas} role="img" aria-label={`${labels.gateway} ${gatewayName}: ${online}/${peers.length} online`} />
      {hover && tip && (
        <div className={s.tip} style={{ transform: `translate(${hover.x}px, ${hover.y}px)` }}>
          <div className={s.tipInner} data-flip={hover.y < 110}>
            {tip}
          </div>
        </div>
      )}
    </div>
  );
}
