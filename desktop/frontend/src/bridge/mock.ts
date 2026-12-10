// In-browser mock of the Go backend (VITE_MOCK=1). Pick a starting scenario with ?s=<name>:
//   setup · daemon · permission · off · disconnected · signin · connecting · connected · expiring · expired · error
// Interactions (connect, disconnect, sign in, settings) behave plausibly so the UI can be explored.
// ?still=1 freezes simulated transitions (for deterministic screenshots).
// Routing all traffic: ?routeAll=1 starts with the choice on, ?internet=0 makes the "map" forbid it,
// ?forbid=1 answers the switch like a machine-mode daemon to a non-root user.
// Exit profiles: ?profiles=0 offers none, ?exit=<id> starts with that way out (x-web, x-all, or an unknown id),
// ?steer=0 never confirms a profile (stays "switching").
import type { Bridge, ExitProfile, Network, Resource, Status, Theme, View } from './types';

const params = new URLSearchParams(location.search);
const still = params.has('still');
const scenario = params.get('s') ?? 'connected';

const SERVER = 'https://warrener.example.org';
const NETWORKS: Network[] = [
  { id: 'n-home', name: 'home', color: 'teal' },
  { id: 'n-lab', name: 'lab', color: 'violet' },
  { id: 'n-office', name: 'office', color: 'amber' },
];
const RESOURCES: Resource[] = [
  { name: 'cobalt', dnsName: 'cobalt.home.warrener.internal', address: '100.64.2.10', services: [{ protocol: 'tcp', ports: '22' }], via: 'peer' },
  { name: 'nas', dnsName: 'nas.home.warrener.internal', address: '100.64.2.14', services: [{ protocol: 'tcp', ports: '443,5000' }], via: 'peer' },
  { name: 'grafana', dnsName: 'grafana.home.warrener.internal', address: '100.64.2.21', services: [{ protocol: 'tcp', ports: '3000' }], via: 'peer' },
  { name: 'home-lan', address: '192.168.1.0/24', cidr: '192.168.1.0/24', services: [{ protocol: 'icmp' }, { protocol: 'tcp', ports: '80,443' }], via: 'route' },
  { name: 'printer', address: '192.168.1.40', services: [{ protocol: 'any' }], via: 'route' },
];

const min = 60_000;
const hour = 60 * min;
const iso = (t: number) => new Date(t).toISOString();

function peer(): Status['peer'] {
  return { id: 'p1', name: 'pf-laptop', ipv4: '100.64.1.7', ipv6: 'fd3a:12:34:101::7', dnsName: 'pf-laptop.home.warrener.internal' };
}

function connectedStatus(left: number, total: number): { status: Status; started: string } {
  const now = Date.now();
  return {
    status: {
      state: 'connected', mode: 'device', serverUrl: SERVER, peer: peer(), network: { id: 'n-home', name: 'home' },
      gateway: { endpoint: 'gw.example.org:51820', lastHandshake: iso(now - 14_000), rxBytes: 48_213_771, txBytes: 6_902_115 },
      expiresAt: iso(now + left), version: '0.1.0',
    },
    started: iso(now + left - total),
  };
}

let routeAll = params.get('routeAll') === '1';
const internet = params.get('internet') !== '0';
const forbid = params.has('forbid');
const PROFILES: ExitProfile[] =
  params.get('profiles') === '0'
    ? []
    : [
        { id: 'x-web', name: 'Web via cobalt', description: 'Web traffic leaves through cobalt, the rest through the gateway' },
        { id: 'x-all', name: 'Everything via hydra', description: 'All traffic leaves through hydra' },
      ];
let exitProfile = params.get('exit') ?? '';
const steer = params.get('steer') !== '0';

/** Derives the route-all fields like the daemon: allowed comes from the map, which exists while up. */
function withRoute(v: View): View {
  const st = v.status;
  if (!st || st.state === 'unconfigured' || st.state === 'logged_out') return v;
  const up = st.state === 'connected' || st.state === 'connecting';
  const offered = up ? PROFILES : [];
  const allowed = up && (exitProfile ? offered.some((p) => p.id === exitProfile) : internet);
  const steered = !exitProfile || steer;
  return {
    ...v,
    status: {
      ...st, routeAll, routeAllAllowed: allowed, internetAllowed: up && internet,
      routeAllActive: routeAll && allowed && steered && st.state === 'connected',
      exitProfile: exitProfile || undefined, exitProfiles: offered,
    },
  };
}

const os = params.get('os') ?? 'linux';
const socket = os === 'windows' ? '\\\\.\\pipe\\warrener' : '/run/warrener/wrn.sock';

function initial(): View {
  const base: View = {
    os,
    daemon: { reachable: true, socket },
    status: { state: 'logged_out', mode: 'device', serverUrl: SERVER, version: '0.1.0' },
    config: { serverUrl: SERVER, networkId: 'n-home', theme: (params.get('theme') as Theme) ?? 'system' },
    version: '0.1.0',
  };
  if (params.has('update')) base.update = { version: '0.4.0', size: 6_084_762, canInstall: true };
  switch (scenario) {
    case 'setup':
      return { ...base, status: { state: 'unconfigured', version: '0.1.0' }, config: { theme: base.config.theme } };
    case 'daemon':
      return { ...base, status: null, daemon: { reachable: false, problem: 'not_running', message: 'The Warrener service (wrn daemon) is not running.', socket } };
    case 'permission':
      return { ...base, status: null, daemon: { reachable: false, problem: 'permission', message: 'No permission to talk to the Warrener service.', socket } };
    case 'off':
      return base;
    case 'disconnected':
      return { ...base, status: { state: 'disconnected', mode: 'device', serverUrl: SERVER, peer: peer(), network: { id: 'n-home', name: 'home' }, version: '0.1.0' } };
    case 'signin':
      return { ...base, busy: 'login' };
    case 'connecting':
      return { ...base, busy: 'connect', status: { ...connectedStatus(8 * hour, 8 * hour).status, state: 'connecting', gateway: { endpoint: 'gw.example.org:51820', rxBytes: 0, txBytes: 0 } } };
    case 'expiring': {
      const c = connectedStatus(7 * min + 20_000, 8 * hour);
      return { ...base, status: c.status, sessionStartedAt: c.started };
    }
    case 'expired':
      return { ...base, status: { ...connectedStatus(0, 8 * hour).status, state: 'expired', expiresAt: iso(Date.now() - 3 * min), gateway: null } };
    case 'error':
      return { ...base, status: { ...connectedStatus(5 * hour, 8 * hour).status, state: 'error', error: 'gateway gw.example.org:51820 not answering (no handshake for 3 min)' }, error: null };
    case 'connected':
    default: {
      const c = connectedStatus(5 * hour + 12 * min, 8 * hour);
      return { ...base, status: c.status, sessionStartedAt: c.started };
    }
  }
}

let view: View = withRoute(initial());
const listeners = new Set<(v: View) => void>();
const emit = () => {
  const snapshot = structuredClone(view);
  listeners.forEach((l) => l(snapshot));
};
const set = (patch: Partial<View>) => {
  view = withRoute({ ...view, ...patch });
  emit();
};
const later = (ms: number, fn: () => void) => {
  if (!still) setTimeout(fn, ms);
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let loginTimer: ReturnType<typeof setTimeout> | undefined;

function goConnecting(networkId: string) {
  const net = NETWORKS.find((n) => n.id === networkId) ?? NETWORKS[0];
  const c = connectedStatus(8 * hour, 8 * hour);
  set({
    busy: 'connect',
    status: { ...c.status, state: 'connecting', network: { id: net.id, name: net.name }, gateway: { endpoint: 'gw.example.org:51820', rxBytes: 0, txBytes: 0 } },
    sessionStartedAt: c.started,
  });
  later(1800, () => {
    const s = connectedStatus(8 * hour, 8 * hour);
    set({ busy: '', status: { ...s.status, network: { id: net.id, name: net.name }, gateway: { ...s.status.gateway!, lastHandshake: iso(Date.now()), rxBytes: 1220, txBytes: 980 } }, sessionStartedAt: s.started });
  });
}

function login(networkId: string): Promise<void> {
  set({ busy: 'login', error: '' });
  return new Promise((resolve) => {
    if (still) return resolve();
    loginTimer = setTimeout(() => {
      goConnecting(networkId);
      resolve();
    }, 2600);
  });
}

export const bridge: Bridge = {
  async state() {
    return structuredClone(view);
  },
  onState(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
  async connect(networkId) {
    const id = networkId || view.config.networkId || NETWORKS[0].id;
    set({ config: { ...view.config, networkId: id }, error: '' });
    const st = view.status?.state;
    if (st === 'logged_out' || st === 'expired' || st === 'unconfigured' || st === 'error') return login(id);
    goConnecting(id);
  },
  async disconnect() {
    set({ busy: 'disconnect' });
    await wait(still ? 0 : 450);
    set({ busy: '', status: { state: 'disconnected', mode: 'device', serverUrl: view.config.serverUrl, peer: peer(), network: view.status?.network, version: '0.1.0' } });
  },
  login: () => login(view.config.networkId || NETWORKS[0].id),
  async setRouteAll(enabled) {
    set({ busy: 'route-all', error: '' });
    await wait(still ? 0 : 350);
    if (forbid) {
      set({ busy: '', error: 'only root may change routing on this machine' });
      throw new Error('only root may change routing on this machine');
    }
    routeAll = enabled;
    set({ busy: '' });
  },
  async setExitProfile(id) {
    set({ busy: 'route-all', error: '' });
    await wait(still ? 0 : 350);
    if (forbid) {
      set({ busy: '', error: 'only root may change routing on this machine' });
      throw new Error('only root may change routing on this machine');
    }
    exitProfile = id;
    set({ busy: '' });
  },
  async cancelLogin() {
    clearTimeout(loginTimer);
    set({ busy: '' });
  },
  async logout() {
    set({ busy: 'logout' });
    await wait(300);
    set({ busy: '', status: { state: 'logged_out', mode: 'device', serverUrl: view.config.serverUrl, version: '0.1.0' }, sessionStartedAt: null });
  },
  async networks() {
    await wait(120);
    return NETWORKS;
  },
  async resources() {
    await wait(still ? 0 : 280);
    return RESOURCES;
  },
  async selectNetwork(id) {
    set({ config: { ...view.config, networkId: id } });
    if (view.status?.state === 'connected') goConnecting(id);
  },
  async setServerUrl(raw) {
    await wait(500);
    let s = raw.trim();
    if (!s) throw new Error('Enter the address of your Warrener server');
    if (!s.includes('://')) s = 'https://' + s;
    s = s.replace(/\/+$/, '').toLowerCase();
    if (s.includes(' ') || !/^https?:\/\/[^/]+\.[^/]+/.test(s)) throw new Error(`cannot reach ${s}`);
    set({ config: { ...view.config, serverUrl: s }, status: { state: 'logged_out', mode: 'device', serverUrl: s, version: '0.1.0' } });
    return s;
  },
  async setTheme(theme) {
    set({ config: { ...view.config, theme } });
  },
  async clearError() {
    set({ error: '' });
  },
  async openDashboard() {
    window.open(view.config.serverUrl ?? SERVER, '_blank');
  },
  async autostart() {
    return localStorage.getItem('mock-autostart') === '1';
  },
  async setAutostart(on) {
    localStorage.setItem('mock-autostart', on ? '1' : '0');
  },
  async installUpdate() {
    if (view.update) set({ update: { ...view.update, installing: true } });
  },
  async copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      /* clipboard may be unavailable in headless browsers */
    }
  },
};
