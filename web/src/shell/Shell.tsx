import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useLiveEvents, useLiveState } from '../api/events';
import { api } from '../api/client';
import { useApi, useList } from '../api/queries';
import type { ExitNode, Route } from '../api/types';
import { useAuth } from '../core/auth';
import { useTheme } from '../core/theme';
import { LOCALES, useI18n } from '../i18n';
import { Avatar, Kbd } from '../ui/bits';
import { Button } from '../ui/Button';
import { Icon, type IconName } from '../ui/Icon';
import { Logo, LogoMark } from '../ui/Logo';
import { Menu } from '../ui/Menu';
import { CommandPalette } from './CommandPalette';
import s from './shell.module.css';

interface NavDef {
  to: string;
  label: string;
  icon: IconName;
  badge?: number;
  badgeLabel?: string;
  end?: boolean;
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function Shell() {
  const { t, locale, setLocale } = useI18n();
  // The server's version (WARRENER_VERSION of the image), not the dashboard build's.
  const version = useApi<{ version: string }>('/health', undefined, { staleTime: 30 * 60_000 }).data?.version;
  const { user, isAdmin, logout } = useAuth();
  const { theme, toggle } = useTheme();
  const live = useLiveState();
  const navigate = useNavigate();
  const location = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useLiveEvents(!!user);
  const pending = useList<Route>(isAdmin ? '/routes' : null, { status: 'pending' }, { refetchInterval: 60_000 });
  const pendingCount = pending.data?.total ?? 0;
  const pendingExits = useList<ExitNode>(isAdmin ? '/exit-nodes' : null, { status: 'pending' }, { refetchInterval: 60_000 });
  const pendingExitCount = pendingExits.data?.total ?? 0;

  useEffect(() => setNavOpen(false), [location.pathname]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const n = t.shell.nav;
  const sections: { title: string; items: NavDef[] }[] = isAdmin
    ? [
        {
          title: n.sectionNetwork,
          items: [
            { to: '/', label: n.overview, icon: 'overview', end: true },
            { to: '/networks', label: n.networks, icon: 'network' },
            { to: '/machines', label: n.machines, icon: 'machine' },
            { to: '/devices', label: n.devices, icon: 'device' },
            { to: '/routes', label: n.routes, icon: 'route', badge: pendingCount, badgeLabel: n.pendingRoutes(pendingCount) },
            { to: '/exits', label: n.exits, icon: 'globe', badge: pendingExitCount, badgeLabel: n.pendingExits(pendingExitCount) },
            { to: '/access', label: n.access, icon: 'access' },
          ],
        },
        {
          title: n.sectionAdmin,
          items: [
            { to: '/users', label: n.users, icon: 'users' },
            { to: '/keys', label: n.keys, icon: 'key' },
            { to: '/gateways', label: n.gateways, icon: 'gateway' },
            { to: '/audit', label: n.audit, icon: 'audit' },
            { to: '/settings', label: n.settings, icon: 'settings' },
          ],
        },
      ]
    : [
        {
          title: n.sectionMe,
          items: [
            { to: '/', label: n.myDevices, icon: 'device', end: true },
            { to: '/resources', label: n.myResources, icon: 'layers' },
            { to: '/connect', label: n.connect, icon: 'download' },
            { to: '/settings', label: n.settings, icon: 'settings' },
          ],
        },
      ];

  const otherLocale = LOCALES.find((l) => l.value !== locale)!;
  const switchLocale = () => {
    setLocale(otherLocale.value);
    void api.patch('/auth/me', { locale: otherLocale.value }).catch(() => undefined);
  };

  return (
    <div className={s.shell}>
      <aside className={s.sidebar} data-open={navOpen} aria-label={n.primary}>
        <div className={s.brand}>
          <NavLink to="/" aria-label={t.common.appName}>
            <Logo />
          </NavLink>
        </div>
        <nav className={s.nav}>
          {sections.map((sec) => (
            <div key={sec.title} style={{ display: 'contents' }}>
              <div className={s.navSection}>{sec.title}</div>
              {sec.items.map((it) => (
                <NavLink key={it.to} to={it.to} end={it.end} className={s.navItem} viewTransition>
                  <Icon name={it.icon} size={17} />
                  <span className={s.navLabel}>{it.label}</span>
                  {!!it.badge && (
                    <span className={s.navBadge} aria-label={it.badgeLabel} title={it.badgeLabel}>
                      {it.badge}
                    </span>
                  )}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className={s.sideFoot}>
          {version && <span>v{version}</span>}
          {import.meta.env.VITE_MOCK === '1' && <span title={t.common.demoMode}>demo</span>}
        </div>
      </aside>
      <div className={s.backdrop} data-open={navOpen} onClick={() => setNavOpen(false)} aria-hidden />

      <div className={s.main}>
        <header className={s.topbar}>
          <Button variant="ghost" iconOnly icon="menu" className={s.menuBtn} onClick={() => setNavOpen(true)}>
            {n.openMenu}
          </Button>
          <NavLink to="/" className={s.mobileBrand} aria-label={t.common.appName}>
            <LogoMark size={24} className="wrn-logo-mark" />
          </NavLink>
          {isAdmin && (
            <button type="button" className={s.searchBtn} onClick={() => setPaletteOpen(true)} aria-label={t.shell.search}>
              <Icon name="search" size={15} />
              <span>{t.shell.searchPlaceholder}</span>
              <span className={s.keys}>
                <Kbd>{isMac ? '⌘' : 'Ctrl'}</Kbd>
                <Kbd>K</Kbd>
              </span>
            </button>
          )}
          <span className={s.spacer} />
          <span className={s.live} data-state={live} title={t.shell.liveHint}>
            <span className={s.liveDot} />
            <span className={s.liveLabel}>{t.shell.live[live]}</span>
          </span>
          <Button variant="ghost" iconOnly icon={theme === 'dark' ? 'sun' : 'moon'} onClick={toggle}>
            {theme === 'dark' ? t.shell.themeLight : t.shell.themeDark}
          </Button>
          <Menu
            header={
              <>
                <div style={{ color: 'var(--text)', fontWeight: 560 }}>{user?.displayName}</div>
                <div>{user?.email}</div>
              </>
            }
            items={[
              { label: t.shell.user.profile, icon: 'user', onSelect: () => navigate('/settings') },
              { label: `${t.shell.user.language}: ${otherLocale.label}`, icon: 'globe', onSelect: switchLocale },
              {
                label: t.shell.user.signOut,
                icon: 'logout',
                separatorBefore: true,
                onSelect: () => void logout().then(() => navigate('/login')),
              },
            ]}
            trigger={(p) => (
              <button type="button" className={s.userBtn} {...p} aria-label={`${t.shell.user.signedInAs} ${user?.displayName}`}>
                <Avatar name={user?.displayName ?? '?'} size={30} />
              </button>
            )}
          />
        </header>
        <main className={s.content} id="main">
          <Outlet />
        </main>
      </div>
      {isAdmin && <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onSwitchLocale={switchLocale} />}
    </div>
  );
}
