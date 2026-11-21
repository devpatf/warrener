import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { prefersReducedMotion } from '../core/motion';
import { bendControl, createPalette, easeInOut, qPoint, startLoop } from './loop';

export interface LoginGraphHandle {
  /** Pulls every tunnel into the hub; resolves when the motion is done. */
  converge(): Promise<void>;
}

interface Node {
  angle: number;
  radius: number;
  bend: number;
  phase: number;
  size: number;
  hue: number;
}
interface Packet {
  node: number;
  t: number;
  speed: number;
  inbound: boolean;
}

const NET_VARS = ['--signal', '--net-blue', '--net-violet', '--signal', '--net-amber'];

/**
 * Ambient hub-and-spoke graph behind the auth screens: nodes drift slowly, small packets run along
 * curved tunnels to the hub. Low contrast on purpose. Static under reduced motion.
 */
export const LoginGraph = forwardRef<LoginGraphHandle, { className?: string; hubX?: number; hubY?: number }>(function LoginGraph(
  { className, hubX = 0.66, hubY = 0.5 },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const state = useRef({ converge: 0, convergeStart: 0, resolve: null as null | (() => void) });
  const loopRef = useRef<ReturnType<typeof startLoop> | null>(null);

  useImperativeHandle(ref, () => ({
    converge() {
      if (prefersReducedMotion()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        state.current.convergeStart = performance.now();
        state.current.resolve = resolve;
        loopRef.current?.wake();
        // safety net in case the tab is hidden
        window.setTimeout(resolve, 900);
      });
    },
  }));

  useEffect(() => {
    const canvas = canvasRef.current!;
    const pal = createPalette();
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const nodes: Node[] = Array.from({ length: 22 }, (_, i) => ({
      angle: (i / 22) * Math.PI * 2 + rnd() * 0.25,
      radius: 0.2 + rnd() * 0.62,
      bend: (rnd() - 0.5) * 0.36,
      phase: rnd() * Math.PI * 2,
      size: 2 + rnd() * 1.8,
      hue: Math.floor(rnd() * NET_VARS.length),
    }));
    const packets: Packet[] = [];
    let spawnAcc = 0;
    let time = 0;

    const loop = startLoop({
      canvas,
      onTheme: () => pal.refresh(),
      draw(ctx, w, h, dt, now) {
        time += dt;
        const narrow = w < 720;
        const hx = narrow ? w * 0.5 : w * hubX;
        const hy = narrow ? h * 0.16 : h * hubY;
        const scale = Math.max(w, h) * (narrow ? 0.75 : 0.55);
        const st = state.current;
        let k = 0;
        if (st.convergeStart) {
          k = Math.min(1, (now - st.convergeStart) / 650);
          if (k >= 1 && st.resolve) {
            st.resolve();
            st.resolve = null;
          }
        }
        const pull = easeInOut(k);
        const line = pal.get('--canvas-ink');

        const pos = nodes.map((n) => {
          const drift = 8 * Math.sin(time * 0.25 + n.phase);
          const r = n.radius * scale * (1 - pull) + drift * (1 - pull);
          const a = n.angle + 0.03 * Math.sin(time * 0.12 + n.phase);
          return [hx + Math.cos(a) * r, hy + Math.sin(a) * r * 0.78] as [number, number];
        });

        // tunnels
        ctx.lineWidth = 1;
        ctx.strokeStyle = line;
        nodes.forEach((n, i) => {
          const [x, y] = pos[i];
          const [cx, cy] = bendControl(x, y, hx, hy, n.bend);
          ctx.globalAlpha = 0.09 + 0.05 * (1 - n.radius);
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.quadraticCurveTo(cx, cy, hx, hy);
          ctx.stroke();
        });

        // packets
        if (dt > 0 && !st.convergeStart) {
          spawnAcc += dt * 2.2;
          while (spawnAcc > 1) {
            spawnAcc -= 1;
            packets.push({ node: Math.floor(Math.random() * nodes.length), t: 0, speed: 0.22 + Math.random() * 0.18, inbound: Math.random() > 0.3 });
          }
        }
        for (let i = packets.length - 1; i >= 0; i--) {
          const p = packets[i];
          p.t += dt * p.speed * (1 + pull * 4);
          if (p.t >= 1) {
            packets.splice(i, 1);
            continue;
          }
          const n = nodes[p.node];
          const [x, y] = pos[p.node];
          const [cx, cy] = bendControl(x, y, hx, hy, n.bend);
          const tt = p.inbound ? p.t : 1 - p.t;
          const [px, py] = qPoint(x, y, cx, cy, hx, hy, tt);
          ctx.globalAlpha = 0.55 * Math.sin(Math.PI * p.t);
          ctx.fillStyle = pal.get(NET_VARS[n.hue]);
          ctx.beginPath();
          ctx.arc(px, py, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }

        // nodes
        nodes.forEach((n, i) => {
          const [x, y] = pos[i];
          ctx.globalAlpha = (0.28 + 0.25 * (1 - n.radius)) * (1 - pull * 0.6);
          ctx.fillStyle = pal.get(NET_VARS[n.hue]);
          ctx.beginPath();
          ctx.arc(x, y, n.size, 0, Math.PI * 2);
          ctx.fill();
        });

        // hub
        const signal = pal.get('--signal');
        ctx.globalAlpha = 0.12 + pull * 0.2;
        ctx.fillStyle = signal;
        ctx.beginPath();
        ctx.arc(hx, hy, 18 + 6 * Math.sin(time * 0.6) * (1 - pull) + pull * 40, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.7;
        ctx.beginPath();
        ctx.arc(hx, hy, 5 + pull * 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      },
    });
    loopRef.current = loop;
    return () => loop.dispose();
  }, [hubX, hubY]);

  return <canvas ref={canvasRef} className={className} aria-hidden />;
});
