// Selects the real Wails bindings or the browser mock at build time (VITE_MOCK=1).
// The condition is a build-time constant, so only one implementation ends up in the bundle.
import type { Bridge } from './types';

export const MOCK = import.meta.env.VITE_MOCK === '1';
export const bridge: Bridge = MOCK ? (await import('./mock')).bridge : (await import('./wails')).bridge;
export * from './types';
