// Mirrors desktop/internal/app.View and desktop/internal/ipc types (docs/contracts.md §5).

export type DaemonState = 'unconfigured' | 'logged_out' | 'disconnected' | 'connecting' | 'connected' | 'expired' | 'error';

export interface Status {
  state: DaemonState;
  mode?: 'device' | 'machine' | 'gateway';
  serverUrl?: string | null;
  peer?: { id: string; name: string; ipv4: string; ipv6: string; dnsName?: string | null } | null;
  network?: { id: string; name: string } | null;
  gateway?: { endpoint: string; lastHandshake?: string | null; rxBytes: number; txBytes: number } | null;
  expiresAt?: string | null;
  /** The daemon renews the session by itself; expiresAt is no sign-in deadline. */
  autoRenew?: boolean | null;
  error?: string | null;
  version?: string | null;
  /** The user's choice: route all traffic through Warrener (kept by the daemon). */
  routeAll?: boolean | null;
  /** The current network map allows the chosen way out (gateway uplink: internetAllowed; profile: offered). */
  routeAllAllowed?: boolean | null;
  /** The map lets this device reach the internet through the gateway's own uplink. */
  internetAllowed?: boolean | null;
  /** Both, and the default route through the tunnel is in place (with an exit profile: once the gateway steers us). */
  routeAllActive?: boolean | null;
  /** The chosen way out: an exit profile id; absent/empty = the gateway's own uplink. */
  exitProfile?: string | null;
  /** Exit profiles the network map offers this device. */
  exitProfiles?: ExitProfile[] | null;
  /** This machine advertises itself as an exit node. */
  exitNode?: { status: string; egress?: string | null; egressUp?: boolean | null } | null;
}

export interface ExitProfile {
  id: string;
  name: string;
  description?: string | null;
}

export type DaemonProblem = 'not_running' | 'permission' | 'error';

export interface View {
  daemon: { reachable: boolean; problem?: DaemonProblem | null; message?: string | null; socket: string };
  status?: Status | null;
  config: { serverUrl?: string | null; networkId?: string | null; theme?: Theme | null };
  busy?: 'connect' | 'disconnect' | 'login' | 'logout' | 'route-all' | '' | null;
  error?: string | null;
  version: string;
  /** runtime.GOOS of the backend ("linux", "windows"). */
  os?: string;
  /** A newer Warrener Desktop offered by the server (/downloads/manifest.json). */
  update?: UpdateInfo | null;
  sessionStartedAt?: string | null;
}

export interface UpdateInfo {
  version: string;
  size: number;
  /** One click (Windows installer, Linux via pkexec); otherwise the package is downloaded and opened. */
  canInstall: boolean;
  installing?: boolean;
  error?: string | null;
}

export type Theme = 'system' | 'light' | 'dark';

export type NetworkColor = 'teal' | 'blue' | 'violet' | 'rose' | 'amber' | 'lime' | 'cyan' | 'slate';

export interface Network {
  id: string;
  name: string;
  color?: NetworkColor | string | null;
}

export type Service = { protocol: 'any' } | { protocol: 'icmp' } | { protocol: 'tcp' | 'udp'; ports: string };

export interface Resource {
  name: string;
  dnsName?: string | null;
  address: string;
  cidr?: string | null;
  services: Service[];
  via?: 'peer' | 'route' | null;
}

/** Everything the UI may ask of the backend. Implemented by wails.ts (real) and mock.ts (browser). */
export interface Bridge {
  state(): Promise<View>;
  onState(cb: (v: View) => void): () => void;
  connect(networkId?: string): Promise<void>;
  disconnect(): Promise<void>;
  login(): Promise<void>;
  cancelLogin(): Promise<void>;
  logout(): Promise<void>;
  setRouteAll(enabled: boolean): Promise<void>;
  /** The way out while routing all traffic: an exit profile id, '' for the gateway's uplink. */
  setExitProfile(id: string): Promise<void>;
  networks(): Promise<Network[]>;
  resources(): Promise<Resource[]>;
  selectNetwork(id: string): Promise<void>;
  setServerUrl(url: string): Promise<string>;
  setTheme(theme: Theme): Promise<void>;
  clearError(): Promise<void>;
  openDashboard(): Promise<void>;
  autostart(): Promise<boolean>;
  setAutostart(enabled: boolean): Promise<void>;
  installUpdate(): Promise<void>;
  copy(text: string): Promise<void>;
}

/** Errors thrown by bound Go methods arrive as objects or strings; normalise to a message. */
export function errorMessage(e: unknown): string {
  if (!e) return 'Unknown error';
  if (typeof e === 'string') return e;
  if (e instanceof Error) return e.message;
  if (typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e);
}
