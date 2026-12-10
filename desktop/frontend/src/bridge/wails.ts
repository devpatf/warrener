// Real bindings: calls into the Go service app.Bridge via the Wails v3 runtime.
// Hand-written (instead of `wails3 generate bindings`) to keep the build free of the CLI; the
// method names below must match desktop/internal/app/bridge.go.
import { Call, Clipboard, Events } from '@wailsio/runtime';
import type { Bridge, Network, Resource, Theme, View } from './types';

const SVC = 'github.com/devpatf/warrener/desktop/internal/app.Bridge.';
const call = <T = void>(method: string, ...args: unknown[]): Promise<T> => Call.ByName(SVC + method, ...args) as Promise<T>;

export const bridge: Bridge = {
  state: () => call<View>('State'),
  onState(cb) {
    return Events.On('warrener:state', (ev: { data: unknown }) => cb(ev.data as View));
  },
  connect: (networkId = '') => call('Connect', networkId),
  disconnect: () => call('Disconnect'),
  login: () => call('Login'),
  cancelLogin: () => call('CancelLogin'),
  logout: () => call('Logout'),
  setRouteAll: (enabled) => call('SetRouteAll', enabled),
  setExitProfile: (id) => call('SetExitProfile', id),
  networks: () => call<Network[]>('Networks').then((n) => n ?? []),
  resources: () => call<Resource[]>('Resources').then((r) => r ?? []),
  selectNetwork: (id) => call('SelectNetwork', id),
  setServerUrl: (url) => call<string>('SetServerURL', url),
  setTheme: (theme: Theme) => call('SetTheme', theme),
  clearError: () => call('ClearError'),
  openDashboard: () => call('OpenDashboard'),
  autostart: () => call<boolean>('Autostart'),
  setAutostart: (on) => call('SetAutostart', on),
  installUpdate: () => call('InstallUpdate'),
  copy: (text) => Clipboard.SetText(text),
};
