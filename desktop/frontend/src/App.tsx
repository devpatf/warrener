import { useCallback, useEffect, useState } from 'react';
import { bridge, errorMessage, type Network, type View } from './bridge';
import { AddressCard } from './components/AddressCard';
import { ConnectToggle } from './components/ConnectToggle';
import { Alert, Close, Download, Gear, Globe, LogoMark } from './components/icons';
import { NetworkPicker } from './components/NetworkPicker';
import { Resources, type ResourcesState } from './components/Resources';
import { RouteAll } from './components/RouteAll';
import { DaemonHelp, Settings, Setup } from './components/Screens';
import { useNow } from './lib/hooks';
import { duration, t } from './lib/i18n';
import { isLive, phaseOf, sessionFraction, type Phase } from './lib/phase';

function useTheme(theme?: string | null) {
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    else delete root.dataset.theme;
  }, [theme]);
}

export function App() {
  const [view, setView] = useState<View | null>(null);
  const [settings, setSettings] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [res, setRes] = useState<ResourcesState>({ kind: 'idle' });
  const [networks, setNetworks] = useState<Network[] | null>(null);
  const now = useNow(1000);

  useEffect(() => {
    const off = bridge.onState(setView);
    bridge.state().then(setView, (e) => setActionErr(errorMessage(e)));
    return off;
  }, []);
  useTheme(view?.config.theme);

  const phase: Phase = phaseOf(view, now);
  const live = isLive(phase);
  const networkId = view?.status?.network?.id ?? view?.config.networkId ?? '';

  // Load reachable resources while connected; refresh every minute and on network change.
  useEffect(() => {
    if (!live) {
      setRes({ kind: 'idle' });
      return;
    }
    let cancelled = false;
    const load = (initial: boolean) => {
      if (initial) setRes({ kind: 'loading' });
      bridge.resources().then(
        (items) => !cancelled && setRes({ kind: 'ok', items }),
        (e) => !cancelled && initial && setRes({ kind: 'error', message: errorMessage(e) }),
      );
    };
    load(true);
    const id = setInterval(() => load(false), 60_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [live, networkId]);

  // Joinable networks need a session at the daemon; (re)load whenever the session state changes.
  const sessionKey = `${view?.status?.state ?? ''}|${view?.config.serverUrl ?? ''}`;
  const loadNetworks = useCallback(() => bridge.networks().then(setNetworks), []);
  useEffect(() => {
    if (!view?.daemon.reachable) return;
    loadNetworks().catch(() => undefined);
  }, [sessionKey, loadNetworks]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setActionErr(null);
    try {
      await fn();
    } catch (e) {
      setActionErr(errorMessage(e));
    }
  }, []);

  if (!view) return <div className="boot" aria-busy="true" />;
  if (phase === 'daemon') return <DaemonHelp view={view} />;
  if (phase === 'setup') return <Setup />;

  const st = view.status;
  const netName = st?.network?.name ?? networks?.find((n) => n.id === view.config.networkId)?.name;
  const exp = st?.expiresAt ? Date.parse(st.expiresAt) : NaN;
  const left = Number.isFinite(exp) ? duration(exp - now) : '';
  const net = netName ?? t('network.default');
  const needsSignin = st?.state !== 'disconnected';
  const autoRenew = !!st?.autoRenew;
  // The choice exists for signed-in devices and machines (gateways never route everything).
  const routeAllOffered = !!st && st.mode !== 'gateway' && st.state !== 'logged_out' && st.state !== 'unconfigured';
  const activeProfile = st?.exitProfile ? st.exitProfiles?.find((p) => p.id === st.exitProfile) : undefined;

  const toggle = () => {
    switch (phase) {
      case 'off':
      case 'error':
        return run(() => bridge.connect(view.config.networkId ?? ''));
      case 'expired':
        // With a stored login the daemon renews on connect; it falls back to the browser sign-in.
        return run(() => (autoRenew ? bridge.connect(view.config.networkId ?? '') : bridge.login()));
      case 'signin':
        return run(() => bridge.cancelLogin());
      case 'connected':
      case 'expiring':
      case 'connecting':
        return run(() => bridge.disconnect());
    }
  };

  const copy = {
    off: { title: t('state.off'), sub: t(needsSignin ? 'state.off.sub.signin' : 'state.off.sub', { network: net }), label: t(needsSignin ? 'toggle.signin' : 'toggle.connect') },
    signin: { title: t('state.signin'), sub: t('state.signin.sub'), label: t('toggle.cancel') },
    connecting: { title: t('state.connecting'), sub: st?.gateway?.endpoint ? t('state.connecting.sub', { gateway: st.gateway.endpoint }) : net, label: t('toggle.disconnect') },
    disconnecting: { title: t('state.disconnecting'), sub: net, label: t('toggle.disconnect') },
    connected: { title: t('state.connected'), sub: t(autoRenew ? 'state.connected.sub.auto' : 'state.connected.sub', { network: net, left }), label: t('toggle.disconnect') },
    expiring: { title: t('state.expiring'), sub: t('state.expiring.sub', { network: net, left }), label: t('toggle.disconnect') },
    expired: autoRenew
      ? { title: t('state.expired'), sub: st?.error || t('state.expired.sub.auto'), label: t('action.reconnect') }
      : { title: t('state.expired'), sub: t('state.expired.sub'), label: t('action.signin') },
    error: { title: t('state.error'), sub: st?.error || '', label: t('action.retry') },
  }[phase as Exclude<Phase, 'setup' | 'daemon'>];

  const banner = actionErr || view.error;

  return (
    <div className="app" data-phase={phase}>
      <header className="top">
        <div className="brand">
          <LogoMark size={22} />
          <span className="brand-name">Warrener</span>
        </div>
        <div className="top-actions">
          <NetworkPicker
            items={networks}
            onOpen={loadNetworks}
            currentId={networkId}
            currentName={netName}
            disabled={phase === 'signin' || phase === 'connecting' || phase === 'disconnecting'}
            onSelect={(id) => run(() => bridge.selectNetwork(id))}
          />
          <button type="button" className="icon-btn" aria-label={t('settings')} title={t('settings')} onClick={() => setSettings(true)}>
            <Gear size={18} />
          </button>
        </div>
      </header>

      {view.update && (
        <div className="banner update" role="status">
          <Download size={16} />
          <span className="banner-text">
            {t('update.available', { version: view.update.version })}
            {view.update.error ? <span className="banner-sub">{view.update.error}</span> : null}
          </span>
          <button type="button" className="btn btn-primary banner-btn" disabled={!!view.update.installing} onClick={() => run(() => bridge.installUpdate())}>
            {view.update.installing ? t('update.installing') : view.update.canInstall ? t('update.install') : t('update.download')}
          </button>
        </div>
      )}

      {banner && (
        <div className="banner" role="alert">
          <Alert size={16} />
          <span className="banner-text">{banner}</span>
          <button
            type="button"
            className="icon-btn small"
            aria-label={t('action.dismiss')}
            onClick={() => {
              setActionErr(null);
              bridge.clearError();
            }}
          >
            <Close size={14} />
          </button>
        </div>
      )}

      <main className="main">
        <section className="hero" aria-live="polite">
          <ConnectToggle
            phase={phase}
            fraction={sessionFraction(view, now)}
            pulseKey={st?.gateway?.lastHandshake}
            label={copy.label}
            ringLabel={t('session.ring', { left })}
            disabled={phase === 'disconnecting' || view.busy === 'logout'}
            onClick={toggle}
          />
          <div className="hero-text">
            <h1 className="hero-title">{copy.title}</h1>
            <p className="hero-sub" title={copy.sub}>
              {copy.sub}
            </p>
            {live && st?.routeAllActive && (
              <p className="hero-badge">
                <Globe size={13} />
                {activeProfile ? t('routeall.badge.via', { name: activeProfile.name }) : t('routeall.badge')}
              </p>
            )}
          </div>
          <div className="hero-actions">
            {phase === 'signin' && (
              <button type="button" className="btn btn-ghost" onClick={() => run(() => bridge.cancelLogin())}>
                {t('action.cancel')}
              </button>
            )}
            {phase === 'expiring' && (
              <button type="button" className="btn btn-warn" onClick={() => run(() => bridge.login())}>
                {t('action.renew')}
              </button>
            )}
            {phase === 'expired' && autoRenew && (
              <button type="button" className="btn btn-primary" onClick={() => run(() => bridge.connect(view.config.networkId ?? ''))}>
                {t('action.reconnect')}
              </button>
            )}
            {phase === 'expired' && !autoRenew && (
              <button type="button" className="btn btn-primary" onClick={() => run(() => bridge.login())}>
                {t('action.signin')}
              </button>
            )}
            {phase === 'error' && (
              <button type="button" className="btn" onClick={() => run(() => bridge.connect(view.config.networkId ?? ''))}>
                {t('action.retry')}
              </button>
            )}
          </div>
        </section>

        {st && (live || phase === 'connecting') && st.peer && <AddressCard status={st} now={now} />}

        {routeAllOffered && (
          <RouteAll
            view={view}
            live={live}
            onChange={(on) => run(() => bridge.setRouteAll(on))}
            onWayOut={(id) => run(() => bridge.setExitProfile(id))}
          />
        )}

        <Resources state={res} live={live} />
      </main>

      {settings && <Settings view={view} onClose={() => setSettings(false)} />}
    </div>
  );
}
