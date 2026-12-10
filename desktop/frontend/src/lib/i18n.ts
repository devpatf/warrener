// Tiny i18n: English is the source, German uses "Sie" (spec §12). Technical terms stay English.
const en = {
  'app.name': 'Warrener',
  'settings': 'Settings',
  'back': 'Back',
  'network': 'Network',
  'network.default': 'Default network',
  'network.choose': 'Choose network',
  'state.off': 'Disconnected',
  'state.off.sub.signin': 'Sign in to connect to {network}',
  'state.off.sub': 'Ready to connect to {network}',
  'state.signin': 'Continue in your browser',
  'state.signin.sub': 'Waiting for you to sign in…',
  'state.connecting': 'Connecting',
  'state.connecting.sub': 'Handshake with {gateway}',
  'state.disconnecting': 'Disconnecting',
  'state.connected': 'Connected',
  'state.connected.sub': '{network} · {left} left',
  'state.connected.sub.auto': '{network} · renews automatically',
  'state.expiring': 'Session ends soon',
  'state.expiring.sub': '{left} left on {network}',
  'state.expired': 'Session expired',
  'state.expired.sub': 'Sign in again to reconnect',
  'state.expired.sub.auto': 'Renewing automatically…',
  'state.error': 'Connection problem',
  'action.connect': 'Connect',
  'action.disconnect': 'Disconnect',
  'action.cancel': 'Cancel',
  'action.signin': 'Sign in again',
  'action.renew': 'Renew session',
  'action.reconnect': 'Reconnect now',
  'action.retry': 'Try again',
  'action.dismiss': 'Dismiss',
  'toggle.connect': 'Connect',
  'toggle.disconnect': 'Disconnect',
  'toggle.cancel': 'Cancel sign-in',
  'toggle.signin': 'Sign in and connect',
  'addr.copy': 'Copy {what}',
  'copied': 'Copied',
  'handshake': 'Handshake {ago}',
  'handshake.none': 'No handshake yet',
  'resources': 'Reachable',
  'resources.empty': 'No resources are shared with you yet.',
  'resources.loading': 'Loading resources…',
  'resources.off': 'Connect to see what you can reach.',
  'resources.error': 'Could not load resources.',
  'resources.copy': 'Click to copy',
  'via.route': 'subnet',
  'setup.title': 'Welcome to Warrener',
  'setup.lead': 'Enter the address of your Warrener server. You will sign in through your browser.',
  'setup.label': 'Server address',
  'setup.placeholder': 'warrener.example.org',
  'setup.continue': 'Continue',
  'setup.checking': 'Checking…',
  'daemon.not_running.title': 'Warrener service not running',
  'daemon.not_running.lead': 'Warrener Desktop needs the background service that manages the tunnel. Start it once:',
  'daemon.permission.title': 'No access to the Warrener service',
  'daemon.permission.lead': 'Your user needs to be in the group “warrener”. Run this, then log out and back in:',
  'daemon.not_running.lead.windows': 'Warrener Desktop needs the background service that manages the tunnel. Start it in a terminal opened as administrator, or reinstall Warrener:',
  'daemon.not_running.lead.macos': 'Warrener Desktop needs the background service that manages the tunnel. Start it in Terminal, or reinstall Warrener:',
  'daemon.permission.lead.macos': 'Your user may not use the Warrener service. Every standard macOS user may (group “staff”); reinstalling Warrener sets the service up again.',
  'daemon.permission.lead.windows': 'Windows denied access to the Warrener service. Reinstall Warrener; if that does not help, sign in to Windows directly (not as a service or scheduled task).',
  'daemon.error.title': 'Cannot reach the Warrener service',
  'daemon.error.lead': 'Something went wrong talking to the background service.',
  'daemon.retrying': 'Retrying automatically',
  'update.available': 'Warrener {version} is available',
  'update.install': 'Update',
  'update.download': 'Download',
  'update.installing': 'Updating…',
  'settings.server': 'Server',
  'settings.server.save': 'Save',
  'settings.server.saved': 'Saved',
  'settings.appearance': 'Appearance',
  'theme.system': 'System',
  'theme.light': 'Light',
  'theme.dark': 'Dark',
  'settings.startup': 'Start at login',
  'settings.startup.hint': 'Starts quietly in the tray.',
  'settings.account': 'Account',
  'settings.dashboard': 'Open dashboard',
  'settings.signout': 'Sign out of this device',
  'settings.about': 'Warrener Desktop {version}',
  'session.ring': 'Session: {left} left',
  'routeall.label': 'Route all traffic through Warrener',
  'routeall.hint': 'Your local network stays reachable.',
  'routeall.denied': 'Your administrator has not allowed internet access through Warrener.',
  'routeall.macos': 'Names outside Warrener use your Mac’s DNS servers.',
  'routeall.badge': 'All traffic via Warrener',
  'routeall.badge.via': 'All traffic · {name}',
  'wayout.label': 'Way out',
  'wayout.choose': 'Choose the way out to the internet',
  'wayout.gateway': 'Gateway',
  'wayout.gateway.hint': 'Through the Warrener gateway’s own internet connection',
  'wayout.unknown': 'Chosen profile',
  'wayout.unavailable': 'The chosen way out is not available for this device.',
  'wayout.unavailable.short': 'Not available for this device',
  'wayout.pending': 'Switching to {name}…',
  'wayout.via': 'Way out: {name}. Your local network stays reachable.',
};

type Key = keyof typeof en;

const de: Partial<Record<Key, string>> = {
  'settings': 'Einstellungen',
  'back': 'Zurück',
  'network.default': 'Standard-Network',
  'network.choose': 'Network wählen',
  'state.off': 'Getrennt',
  'state.off.sub.signin': 'Melden Sie sich an, um {network} zu verbinden',
  'state.off.sub': 'Bereit für {network}',
  'state.signin': 'Weiter im Browser',
  'state.signin.sub': 'Warte auf Ihre Anmeldung…',
  'state.connecting': 'Verbinde',
  'state.connecting.sub': 'Handshake mit {gateway}',
  'state.disconnecting': 'Trenne',
  'state.connected': 'Verbunden',
  'state.connected.sub': '{network} · noch {left}',
  'state.connected.sub.auto': '{network} · verlängert sich automatisch',
  'state.expiring': 'Session endet bald',
  'state.expiring.sub': 'Noch {left} in {network}',
  'state.expired': 'Session abgelaufen',
  'state.expired.sub': 'Melden Sie sich erneut an, um sich zu verbinden',
  'state.expired.sub.auto': 'Wird automatisch verlängert…',
  'state.error': 'Verbindungsproblem',
  'action.connect': 'Verbinden',
  'action.disconnect': 'Trennen',
  'action.cancel': 'Abbrechen',
  'action.signin': 'Erneut anmelden',
  'action.renew': 'Session verlängern',
  'action.reconnect': 'Jetzt neu verbinden',
  'action.retry': 'Erneut versuchen',
  'action.dismiss': 'Schließen',
  'toggle.connect': 'Verbinden',
  'toggle.disconnect': 'Trennen',
  'toggle.cancel': 'Anmeldung abbrechen',
  'toggle.signin': 'Anmelden und verbinden',
  'addr.copy': '{what} kopieren',
  'copied': 'Kopiert',
  'handshake': 'Handshake {ago}',
  'handshake.none': 'Noch kein Handshake',
  'resources': 'Erreichbar',
  'resources.empty': 'Für Sie sind noch keine Ressourcen freigegeben.',
  'resources.loading': 'Lade Ressourcen…',
  'resources.off': 'Verbinden Sie sich, um zu sehen, was Sie erreichen.',
  'resources.error': 'Ressourcen konnten nicht geladen werden.',
  'resources.copy': 'Klicken zum Kopieren',
  'via.route': 'Subnetz',
  'setup.title': 'Willkommen bei Warrener',
  'setup.lead': 'Geben Sie die Adresse Ihres Warrener-Servers ein. Die Anmeldung erfolgt im Browser.',
  'setup.label': 'Server-Adresse',
  'setup.continue': 'Weiter',
  'setup.checking': 'Prüfe…',
  'daemon.not_running.title': 'Warrener-Dienst läuft nicht',
  'daemon.not_running.lead': 'Warrener Desktop braucht den Hintergrunddienst, der den Tunnel verwaltet. Starten Sie ihn einmalig:',
  'daemon.permission.title': 'Kein Zugriff auf den Warrener-Dienst',
  'daemon.permission.lead': 'Ihr Benutzer muss in der Gruppe „warrener“ sein. Führen Sie dies aus und melden Sie sich neu an:',
  'daemon.not_running.lead.windows': 'Warrener Desktop braucht den Hintergrunddienst, der den Tunnel verwaltet. Starten Sie ihn in einem Terminal als Administrator oder installieren Sie Warrener neu:',
  'daemon.not_running.lead.macos': 'Warrener Desktop braucht den Hintergrunddienst, der den Tunnel verwaltet. Starten Sie ihn im Terminal oder installieren Sie Warrener neu:',
  'daemon.permission.lead.macos': 'Ihr Benutzer darf den Warrener-Dienst nicht verwenden. Jeder normale macOS-Benutzer darf das (Gruppe „staff“); eine Neuinstallation richtet den Dienst neu ein.',
  'daemon.permission.lead.windows': 'Windows verweigert den Zugriff auf den Warrener-Dienst. Installieren Sie Warrener neu; hilft das nicht, melden Sie sich direkt bei Windows an (nicht als Dienst oder geplante Aufgabe).',
  'daemon.error.title': 'Warrener-Dienst nicht erreichbar',
  'daemon.error.lead': 'Bei der Verbindung zum Hintergrunddienst ist etwas schiefgelaufen.',
  'daemon.retrying': 'Wird automatisch erneut versucht',
  'update.available': 'Warrener {version} ist verfügbar',
  'update.install': 'Aktualisieren',
  'update.download': 'Herunterladen',
  'update.installing': 'Wird aktualisiert…',
  'settings.server.save': 'Speichern',
  'settings.server.saved': 'Gespeichert',
  'settings.appearance': 'Darstellung',
  'theme.light': 'Hell',
  'theme.dark': 'Dunkel',
  'settings.startup': 'Beim Anmelden starten',
  'settings.startup.hint': 'Startet unauffällig im Tray.',
  'settings.account': 'Konto',
  'settings.dashboard': 'Dashboard öffnen',
  'settings.signout': 'Dieses Gerät abmelden',
  'session.ring': 'Session: noch {left}',
  'routeall.label': 'Gesamten Datenverkehr über Warrener leiten',
  'routeall.hint': 'Ihr lokales Netzwerk bleibt erreichbar.',
  'routeall.denied': 'Ihr Administrator hat den Internetzugang über Warrener nicht freigegeben.',
  'routeall.macos': 'Namen außerhalb von Warrener nutzen die DNS-Server Ihres Mac.',
  'routeall.badge': 'Gesamter Datenverkehr über Warrener',
  'routeall.badge.via': 'Gesamter Datenverkehr · {name}',
  'wayout.label': 'Ausgang',
  'wayout.choose': 'Ausgang ins Internet wählen',
  'wayout.gateway': 'Gateway',
  'wayout.gateway.hint': 'Über die Internetverbindung des Warrener-Gateways',
  'wayout.unknown': 'Gewähltes Profil',
  'wayout.unavailable': 'Der gewählte Ausgang ist für dieses Gerät nicht verfügbar.',
  'wayout.unavailable.short': 'Für dieses Gerät nicht verfügbar',
  'wayout.pending': 'Wechsle zu {name} …',
  'wayout.via': 'Ausgang: {name}. Ihr lokales Netzwerk bleibt erreichbar.',
};

const lang = (new URLSearchParams(location.search).get('lang') ?? navigator.language ?? 'en').toLowerCase().startsWith('de') ? 'de' : 'en';
export const locale = lang;

export function t(key: Key, vars?: Record<string, string | number>): string {
  let s = (lang === 'de' ? de[key] : undefined) ?? en[key];
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}

/** "5 h 12 min", "7 min", "45 s" */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (h < 48) return rest ? `${h} h ${rest} min` : `${h} h`;
  return lang === 'de' ? `${Math.round(h / 24)} Tage` : `${Math.round(h / 24)} days`;
}

/** "12 s ago" / "vor 12 s" */
export function ago(ms: number): string {
  const d = duration(ms);
  return lang === 'de' ? `vor ${d}` : `${d} ago`;
}

export function bytes(n: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  const num = v >= 100 || i === 0 ? Math.round(v).toString() : v.toFixed(1);
  return `${lang === 'de' ? num.replace('.', ',') : num} ${units[i]}`;
}
