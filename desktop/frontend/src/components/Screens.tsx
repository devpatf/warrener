import { useEffect, useState, type FormEvent } from 'react';
import { bridge, errorMessage, type Theme, type View } from '../bridge';
import { useCopy } from '../lib/hooks';
import { t } from '../lib/i18n';
import { ArrowLeft, Check, Copy, External, LogoMark, Motif } from './icons';

/** First run: ask for the server address. */
export function Setup() {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await bridge.setServerUrl(url);
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="screen setup">
      <div className="setup-art" aria-hidden="true">
        <Motif size={84} />
      </div>
      <h1>{t('setup.title')}</h1>
      <p className="lead">{t('setup.lead')}</p>
      <form onSubmit={submit} className="setup-form" noValidate>
        <label className="field">
          <span className="field-label">{t('setup.label')}</span>
          <input className="input mono" type="url" inputMode="url" autoFocus autoComplete="url" spellCheck={false} placeholder={t('setup.placeholder')} value={url} onChange={(e) => setUrl(e.target.value)} aria-invalid={!!err} aria-describedby={err ? 'setup-err' : undefined} />
        </label>
        {err && (
          <p id="setup-err" className="field-error" role="alert">
            {err}
          </p>
        )}
        <button className="btn btn-primary btn-block" disabled={busy || !url.trim()}>
          {busy ? t('setup.checking') : t('setup.continue')}
        </button>
      </form>
    </main>
  );
}

function CommandLine({ cmd, prompt = '$' }: { cmd: string; prompt?: string }) {
  const { copied, copy } = useCopy();
  return (
    <button type="button" className="cmd mono" onClick={() => copy(cmd)} title={t('addr.copy', { what: '' }).trim()}>
      <span className="cmd-prompt" aria-hidden="true">{prompt}</span>
      <span className="cmd-text">{cmd}</span>
      <span className={`copy-ico ${copied ? 'is-done' : ''}`} aria-hidden="true">
        <Copy size={14} className="i-copy" />
        <Check size={14} className="i-check" />
      </span>
    </button>
  );
}

/** The daemon socket is missing or not accessible. */
export function DaemonHelp({ view }: { view: View }) {
  const p = view.daemon.problem ?? 'error';
  const windows = view.os === 'windows';
  const macos = view.os === 'darwin';
  const lead =
    p === 'error'
      ? ('daemon.error.lead' as const)
      : windows
        ? (`daemon.${p}.lead.windows` as const)
        : macos
          ? (`daemon.${p}.lead.macos` as const)
          : (`daemon.${p}.lead` as const);
  return (
    <main className="screen daemon">
      <div className="setup-art is-muted" aria-hidden="true">
        <Motif size={72} />
      </div>
      <h1>{t(`daemon.${p}.title` as 'daemon.error.title')}</h1>
      <p className="lead">{t(lead)}</p>
      {p === 'not_running' &&
        (windows ? (
          <CommandLine prompt=">" cmd="sc.exe start Warrener" />
        ) : macos ? (
          <CommandLine cmd="sudo wrn service start" />
        ) : (
          <CommandLine cmd="sudo systemctl enable --now wrn" />
        ))}
      {p === 'permission' && !windows && !macos && <CommandLine cmd="sudo usermod -aG warrener $USER" />}
      {p === 'error' && view.daemon.message && <p className="mono small muted">{view.daemon.message}</p>}
      <p className="retrying">
        <span className="dot-spin" aria-hidden="true" />
        {t('daemon.retrying')} · <span className="mono">{view.daemon.socket}</span>
      </p>
    </main>
  );
}

/** Settings sheet: server, appearance, autostart, account. */
export function Settings({ view, onClose }: { view: View; onClose(): void }) {
  const [url, setUrl] = useState(view.config.serverUrl ?? '');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [auto, setAuto] = useState<boolean | null>(null);
  const theme: Theme = view.config.theme || 'system';
  const signedIn = !!view.status && view.status.state !== 'logged_out' && view.status.state !== 'unconfigured';

  useEffect(() => {
    bridge.autostart().then(setAuto, () => setAuto(null));
  }, []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErr(null);
    try {
      const u = await bridge.setServerUrl(url);
      setUrl(u);
      setSaved(true);
      setTimeout(() => setSaved(false), 1600);
    } catch (x) {
      setErr(errorMessage(x));
    } finally {
      setSaving(false);
    }
  };
  const toggleAuto = async () => {
    const next = !auto;
    setAuto(next);
    try {
      await bridge.setAutostart(next);
    } catch (x) {
      setAuto(!next);
      setErr(errorMessage(x));
    }
  };

  return (
    <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="settings-h">
      <header className="sheet-h">
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t('back')} autoFocus>
          <ArrowLeft size={18} />
        </button>
        <h1 id="settings-h">{t('settings')}</h1>
      </header>
      <div className="sheet-body">
        <form className="group" onSubmit={save}>
          <h2>{t('settings.server')}</h2>
          <div className="input-row">
            <input className="input mono" value={url} onChange={(e) => setUrl(e.target.value)} spellCheck={false} aria-label={t('setup.label')} placeholder={t('setup.placeholder')} aria-invalid={!!err} />
            <button className="btn" disabled={saving || !url.trim() || url === view.config.serverUrl}>
              {saved ? <Check size={15} /> : null}
              {saved ? t('settings.server.saved') : t('settings.server.save')}
            </button>
          </div>
          {err && (
            <p className="field-error" role="alert">
              {err}
            </p>
          )}
        </form>

        <div className="group">
          <h2>{t('settings.appearance')}</h2>
          <div className="segmented" role="radiogroup" aria-label={t('settings.appearance')}>
            {(['system', 'light', 'dark'] as Theme[]).map((th) => (
              <button key={th} type="button" role="radio" aria-checked={theme === th} className={theme === th ? 'is-on' : ''} onClick={() => bridge.setTheme(th)}>
                {t(`theme.${th}`)}
              </button>
            ))}
          </div>
        </div>

        <div className="group">
          <button type="button" className="switch-row" role="switch" aria-checked={!!auto} disabled={auto === null} onClick={toggleAuto}>
            <span>
              <span className="switch-label">{t('settings.startup')}</span>
              <span className="switch-hint">{t('settings.startup.hint')}</span>
            </span>
            <span className={`switch ${auto ? 'is-on' : ''}`} aria-hidden="true">
              <span className="switch-knob" />
            </span>
          </button>
        </div>

        <div className="group">
          <h2>{t('settings.account')}</h2>
          <button type="button" className="link-row" onClick={() => bridge.openDashboard()} disabled={!view.config.serverUrl}>
            {t('settings.dashboard')} <External size={14} />
          </button>
          <button type="button" className="link-row is-danger" onClick={() => bridge.logout()} disabled={!signedIn || !!view.busy}>
            {t('settings.signout')}
          </button>
        </div>
      </div>
      <footer className="sheet-f">
        <LogoMark size={16} />
        <span>{t('settings.about', { version: view.version })}</span>
      </footer>
    </div>
  );
}
