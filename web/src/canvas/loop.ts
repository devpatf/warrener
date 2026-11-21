import { prefersReducedMotion } from '../core/motion';

export interface Palette {
  get(name: string): string;
}

/** Reads CSS custom properties (oklch strings work directly as canvas colours). Cached until the theme changes. */
export function createPalette(): Palette & { refresh(): void } {
  const cache = new Map<string, string>();
  return {
    get(name: string) {
      let v = cache.get(name);
      if (v === undefined) {
        v = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888';
        cache.set(name, v);
      }
      return v;
    },
    refresh() {
      cache.clear();
    },
  };
}

export interface LoopOptions {
  canvas: HTMLCanvasElement;
  /** Draw one frame. `dt` in seconds (0 for static redraws). */
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number, dt: number, now: number) => void;
  onResize?: (w: number, h: number) => void;
  onTheme?: () => void;
  /** Whether the scene animates continuously. Reduced motion → static frames only. */
  animated?: boolean;
}

/**
 * HiDPI canvas with a rAF loop that pauses while the tab is hidden or the canvas is scrolled out of view.
 * With reduced motion it renders static frames on demand (`invalidate()`).
 */
export function startLoop(o: LoopOptions) {
  const ctx = o.canvas.getContext('2d')!;
  let w = 0;
  let h = 0;
  let raf = 0;
  let last = 0;
  let visible = true;
  let disposed = false;
  const reduced = () => prefersReducedMotion() || o.animated === false;

  const resize = () => {
    const rect = o.canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    w = Math.max(1, rect.width);
    h = Math.max(1, rect.height);
    o.canvas.width = Math.round(w * dpr);
    o.canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    o.onResize?.(w, h);
    frame(0);
  };

  const frame = (dt: number) => {
    ctx.clearRect(0, 0, w, h);
    o.draw(ctx, w, h, dt, performance.now());
  };

  const tick = (t: number) => {
    raf = 0;
    if (disposed) return;
    const dt = last ? Math.min(0.05, (t - last) / 1000) : 0;
    last = t;
    frame(dt);
    schedule();
  };

  const schedule = () => {
    if (disposed || raf || reduced() || !visible || document.hidden) return;
    raf = requestAnimationFrame(tick);
  };

  const stop = () => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    last = 0;
  };

  const onVis = () => {
    if (document.hidden) stop();
    else schedule();
  };
  const onTheme = () => {
    o.onTheme?.();
    frame(0);
  };

  const ro = new ResizeObserver(resize);
  ro.observe(o.canvas);
  const io = new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (visible) schedule();
    else stop();
  });
  io.observe(o.canvas);
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('wrn-theme', onTheme);
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  mq.addEventListener('change', onTheme);
  const rm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const onRm = () => (reduced() ? stop() : schedule());
  rm.addEventListener('change', onRm);

  resize();
  schedule();

  return {
    /** Redraw now (for static mode or after data changes). */
    invalidate() {
      if (!raf) frame(0);
      schedule();
    },
    /** Force continuous animation briefly even in static mode is not allowed; this just (re)starts the loop. */
    wake: schedule,
    get size() {
      return { w, h };
    },
    dispose() {
      disposed = true;
      stop();
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('wrn-theme', onTheme);
      mq.removeEventListener('change', onTheme);
      rm.removeEventListener('change', onRm);
    },
  };
}

export const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** Point on a quadratic Bézier. */
export function qPoint(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, t: number): [number, number] {
  const u = 1 - t;
  return [u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1];
}

/** Control point that bends the straight line a→b sideways by `bend` × length. */
export function bendControl(ax: number, ay: number, bx: number, by: number, bend: number): [number, number] {
  const mx = (ax + bx) / 2;
  const my = (ay + by) / 2;
  const dx = bx - ax;
  const dy = by - ay;
  return [mx - dy * bend, my + dx * bend];
}
