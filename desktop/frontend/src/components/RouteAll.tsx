import type { View } from '../bridge/types';
import { t } from '../lib/i18n';

interface Props {
  view: View;
  /** Connected: only then does the daemon know whether the network map allows internet access. */
  live: boolean;
  onChange(enabled: boolean): void;
}

/**
 * "Route all traffic through Warrener". The switch always shows the stored choice and can always be
 * turned off; while the map does not allow internet access it has no effect, and the hint says so.
 */
export function RouteAll({ view, live, onChange }: Props) {
  const st = view.status;
  if (!st) return null;
  const on = !!st.routeAll;
  const denied = live && !st.routeAllAllowed;
  return (
    <section className="card route-all">
      <button type="button" className="switch-row" role="switch" aria-checked={on} disabled={!!view.busy} onClick={() => onChange(!on)}>
        <span>
          <span className="switch-label">{t('routeall.label')}</span>
          <span className={`switch-hint ${denied ? 'is-warn' : ''}`}>{t(denied ? 'routeall.denied' : 'routeall.hint')}</span>
          {view.os === 'darwin' && on && !denied && <span className="switch-hint">{t('routeall.macos')}</span>}
        </span>
        <span className={`switch ${on ? 'is-on' : ''} ${on && denied ? 'is-inert' : ''}`} aria-hidden="true">
          <span className="switch-knob" />
        </span>
      </button>
    </section>
  );
}
