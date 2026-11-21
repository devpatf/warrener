import { useEffect, useRef, useState } from 'react';
import { handshakeBus, routeApprovedBus } from '../core/bus';
import { formatRate } from '../core/format';
import { prefersReducedMotion } from '../core/motion';
import type { NetworkColor, Route, TopologyPeer } from '../api/types';
import { bendControl, createPalette, easeOut, qPoint, startLoop } from './loop';
import s from './topology.module.css';

interface Props {
  networks: { id: string; name: string; color: NetworkColor }[];
  peers: TopologyPeer[];
  routes?: Route[];
  gatewayName?: string;
  gatewayOnline?: boolean;
  onSelect?: (peerId: string) => void;
  labels: { gateway: string; offline: string; rx: string; tx: string; route: string };
}

interface Laid {
  peer: TopologyPeer;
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
}

const GAP = 0.16; // radians between network sectors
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

/**
 * Live topology: gateway in the centre, peers on a ring grouped and coloured by network.
 * Packet density ∝ current traffic, offline peers fade, handshakes send a ring, approved routes snap in.
 * Canvas; paused while hidden; static (line weight encodes traffic) under reduced motion.
 */
export function Topology({ networks, peers, routes = [], gatewayName = 'gateway', gatewayOnline = true, onSelect, labels }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ peer: TopologyPeer; x: number; y: number } | null>(null);
  const data = useRef({ networks, peers, routes, gatewayName, gatewayOnline });
  const api = useRef<{ invalidate: () => void; relayout: () => void } | null>(null);
  const hoverId = useRef<string | null>(null);
  const select = useRef(onSelect);
  select.current = onSelect;

  useEffect(() => {
    data.current = { networks, peers, routes, gatewayName, gatewayOnline };
    api.current?.relayout();
  }, [networks, peers, routes, gatewayName, gatewayOnline]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const pal = createPalette();
    let laid: Laid[] = [];
    const byId = new Map<string, Laid>();
    const known = new Set<string>();
    let first = true;
    const packets: Packet[] = [];
    const pulses: Pulse[] = [];
    const sats = new Map<string, Sat>();
    const acc = new Map<string, number>();
    let cx = 0;
    let cy = 0;
    let R = 0;
    let W = 0;
    let H = 0;
    let time = 0;

    const layout = () => {
      const { networks: nets, peers: ps, routes: rs } = data.current;
      cx = W / 2;
      cy = H / 2;
      const wide = W >= 520;
      R = Math.max(40, wide ? Math.min(W * 0.34, H * 0.38) : Math.min(W * 0.42, H * 0.42));
      const order = new Map(nets.map((n, i) => [n.id, i]));
      const sorted = [...ps].sort((a, b) => (order.get(a.networkId) ?? 99) - (order.get(b.networkId) ?? 99) || a.name.localeCompare(b.name));
      const groups = nets.map((n) => ({ net: n, items: sorted.filter((p) => p.networkId === n.id) })).filter((g) => g.items.length);
      const total = sorted.length || 1;
      const usable = Math.PI * 2 - GAP * groups.length;
      let a = -Math.PI / 2 + GAP / 2;
      const next: Laid[] = [];
      for (const g of groups) {
        const span = (usable * g.items.length) / total;
        const step = span / g.items.length;
        const color = pal.get(`--net-${g.net.color}`);
        g.items.forEach((p, i) => {
          const angle = a + step * (i + 0.5);
          const stagger = total > 26 ? (i % 2 ? 0.82 : 1) : 1;
          const r = R * stagger;
          const prev = byId.get(p.id);
          next.push({
            peer: p,
            angle,
            x: cx + Math.cos(angle) * r,
            y: cy + Math.sin(angle) * r,
            color,
            bend: 0.1 * (i % 2 ? 1 : -1) * 0.6 + 0.06,
            born: prev ? prev.born : first || known.has(p.id) ? 1 : 0,
            label: null,
          });
          known.add(p.id);
        });
        a += span + GAP;
      }
      laid = next;
      byId.clear();
      for (const l of laid) byId.set(l.peer.id, l);
      // routes: approved ones become satellites
      const live = new Set<string>();
      for (const r of rs) {
        if (r.status !== 'approved' || !byId.has(r.peerId)) continue;
        live.add(r.id);
        if (!sats.has(r.id)) sats.set(r.id, { route: r, born: first ? 1 : 0 });
      }
      for (const id of [...sats.keys()]) if (!live.has(id)) sats.delete(id);
      // label placement: avoid other labels, nodes, route satellites and the gateway caption
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const obstacles: Box[] = [{ x0: cx - 60, y0: cy - 30, x1: cx + 60, y1: cy + 40 }];
        for (const sat of sats.values()) {
          const l = byId.get(sat.route.peerId);
          if (!l) continue;
          const idx = [...sats.values()].filter((x) => x.route.peerId === l.peer.id).indexOf(sat);
          const ang = l.angle + (idx - 0.5) * 0.18;
          const sx = l.x + Math.cos(ang) * 30;
          const sy = l.y + Math.sin(ang) * 30;
          obstacles.push({ x0: sx - 6, y0: sy - 6, x1: sx + 6, y1: sy + 6 });
        }
        ctx.font = `500 ${LABEL_FONT}px ${getComputedStyle(document.body).fontFamily}`;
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
      const hov = hoverId.current;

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
        ctx.globalAlpha = (on ? 0.34 : 0.13) * (hov && hov !== l.peer.id ? 0.45 : 1) + (hov === l.peer.id ? 0.4 : 0);
        ctx.lineWidth = on ? (prefersReducedMotion() ? 1 + Math.min(3, Math.max(0, Math.log10(rate + 1) - 3)) : 1.25) : 1;
        if (!on) ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(ex, ey);
        ctx.quadraticCurveTo(cx + (qx - cx) * g, cy + (qy - cy) * g, cx, cy);
        ctx.stroke();
        ctx.restore();
      }

      // route satellites
      for (const sat of sats.values()) {
        const l = byId.get(sat.route.peerId);
        if (!l) continue;
        if (sat.born < 1) sat.born = Math.min(1, sat.born + (dt || 1) / 0.6);
        const k = easeOut(sat.born);
        const d = 30 * k;
        const idx = l.peer.id ? [...sats.values()].filter((x) => x.route.peerId === l.peer.id).indexOf(sat) : 0;
        const ang = l.angle + (idx - 0.5) * 0.18;
        const sx = l.x + Math.cos(ang) * d;
        const sy = l.y + Math.sin(ang) * d;
        ctx.save();
        ctx.globalAlpha = 0.5 * k;
        ctx.strokeStyle = l.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(l.x, l.y);
        ctx.lineTo(sx, sy);
        ctx.stroke();
        ctx.globalAlpha = 0.9 * k;
        ctx.fillStyle = pal.get('--surface');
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
          ctx.globalAlpha = 0.9 * Math.sin(Math.PI * Math.min(1, p.t * 1.05));
          ctx.fillStyle = l.color;
          ctx.beginPath();
          ctx.arc(px, py, 1.9, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // nodes
      ctx.font = `500 ${LABEL_FONT}px ${getComputedStyle(document.body).fontFamily}`;
      ctx.textBaseline = 'middle';
      for (const l of laid) {
        if (l.born < 1) l.born = Math.min(1, l.born + (dt || 1) / 0.7);
        const g = easeOut(l.born);
        const x = cx + (l.x - cx) * g;
        const y = cy + (l.y - cy) * g;
        const on = l.peer.online;
        const isHov = hov === l.peer.id;
        const r = (l.peer.kind === 'machine' ? 5 : 4) + (isHov ? 1.5 : 0);
        ctx.globalAlpha = on ? 1 : 0.4;
        ctx.fillStyle = pal.get('--surface');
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
          ctx.globalAlpha = (on ? (hov ? 0.45 : 0.85) : 0.45) * g;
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
      ctx.fillStyle = pal.get('--surface');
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
      ctx.font = `600 11px ${getComputedStyle(document.body).fontFamily}`;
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

    const pick = (e: PointerEvent | MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      let best: Laid | null = null;
      let bd = 16 * 16;
      for (const l of laid) {
        const d = (l.x - mx) ** 2 + (l.y - my) ** 2;
        if (d < bd) {
          bd = d;
          best = l;
        }
      }
      return best;
    };
    const onMove = (e: PointerEvent) => {
      const l = pick(e);
      const id = l?.peer.id ?? null;
      canvas.style.cursor = l ? 'pointer' : 'default';
      if (id !== hoverId.current) {
        hoverId.current = id;
        setHover(l ? { peer: l.peer, x: l.x, y: l.y } : null);
        loop.invalidate();
      }
    };
    const onLeave = () => {
      hoverId.current = null;
      setHover(null);
      loop.invalidate();
    };
    const onClick = (e: MouseEvent) => {
      const l = pick(e);
      if (l) select.current?.(l.peer.id);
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

  const net = hover ? networks.find((n) => n.id === hover.peer.networkId) : undefined;
  return (
    <div className={s.wrap} ref={wrapRef}>
      <canvas ref={canvasRef} className={s.canvas} role="img" aria-label={`${labels.gateway} ${gatewayName}: ${peers.filter((p) => p.online).length}/${peers.length} ${'online'}`} />
      {hover && (
        <div className={s.tip} style={{ transform: `translate(${hover.x}px, ${hover.y}px)` }}>
          <div className={s.tipInner} data-flip={hover.y < 80}>
            <div className={s.tipTitle}>{hover.peer.name}</div>
            <div className={s.tipSub}>
              {net?.name}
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
          </div>
        </div>
      )}
    </div>
  );
}
