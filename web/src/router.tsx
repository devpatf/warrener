import type { ReactNode } from 'react';
import { createHashRouter, Navigate, useLocation } from 'react-router';
import { useAuth } from './core/auth';
import { Shell } from './shell/Shell';
import { Splash } from './pages/auth/Splash';
import { LoginPage } from './pages/auth/Login';
import { SetupPage } from './pages/auth/Setup';
import { ConsentPage } from './pages/auth/Consent';
import { DevicePage } from './pages/auth/Device';
import { OverviewPage } from './pages/Overview';
import { NetworksPage } from './pages/networks/Networks';
import { NetworkDetailPage } from './pages/networks/NetworkDetail';
import { MachinesPage, DevicesPage } from './pages/peers/PeersList';
import { PeerDetailPage } from './pages/peers/PeerDetail';
import { RoutesPage } from './pages/Routes';
import { ExitsPage } from './pages/exits/Exits';
import { AccessPage } from './pages/access/Access';
import { PolicyEditorPage } from './pages/access/PolicyEditor';
import { UsersPage } from './pages/Users';
import { KeysPage } from './pages/Keys';
import { GatewaysPage } from './pages/Gateways';
import { AuditPage } from './pages/Audit';
import { SettingsPage } from './pages/settings/Settings';
import { MyDevicesPage } from './pages/member/MyDevices';
import { MyResourcesPage } from './pages/member/MyResources';
import { ConnectPage } from './pages/member/Connect';
import { NotFound } from './pages/NotFound';

/** Redirects to the login screen (remembering where we were) unless signed in. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <Splash />;
  if (!user) {
    const returnTo = loc.pathname === '/' && !loc.search ? '' : `?returnTo=${encodeURIComponent('#' + loc.pathname + loc.search)}`;
    return <Navigate to={`/login${returnTo}`} replace />;
  }
  return <>{children}</>;
}

function AdminOnly({ children }: { children: ReactNode }) {
  const { isAdmin } = useAuth();
  return isAdmin ? <>{children}</> : <Navigate to="/" replace />;
}

function Home() {
  const { isAdmin } = useAuth();
  return isAdmin ? <OverviewPage /> : <MyDevicesPage />;
}

const admin = (el: ReactNode) => <AdminOnly>{el}</AdminOnly>;

export const router = createHashRouter([
  { path: '/login', element: <LoginPage /> },
  { path: '/setup', element: <SetupPage /> },
  { path: '/oauth/consent', element: <RequireAuth><ConsentPage /></RequireAuth> },
  { path: '/device', element: <RequireAuth><DevicePage /></RequireAuth> },
  {
    path: '/',
    element: (
      <RequireAuth>
        <Shell />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <Home /> },
      { path: 'networks', element: admin(<NetworksPage />) },
      { path: 'networks/:id', element: admin(<NetworkDetailPage />) },
      { path: 'machines', element: admin(<MachinesPage />) },
      { path: 'devices', element: admin(<DevicesPage />) },
      { path: 'peers/:id', element: admin(<PeerDetailPage />) },
      { path: 'routes', element: admin(<RoutesPage />) },
      { path: 'exits', element: admin(<ExitsPage />) },
      { path: 'access', element: admin(<AccessPage />) },
      { path: 'access/new', element: admin(<PolicyEditorPage />) },
      { path: 'access/:id', element: admin(<PolicyEditorPage />) },
      { path: 'users', element: admin(<UsersPage />) },
      { path: 'keys', element: admin(<KeysPage />) },
      { path: 'gateways', element: admin(<GatewaysPage />) },
      { path: 'audit', element: admin(<AuditPage />) },
      { path: 'settings', element: <SettingsPage /> },
      { path: 'resources', element: <MyResourcesPage /> },
      { path: 'connect', element: <ConnectPage /> },
      { path: '*', element: <NotFound /> },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]);
