import { forwardRef, type ReactNode } from 'react';
import { LoginGraph, type LoginGraphHandle } from '../../canvas/LoginGraph';
import { useTheme } from '../../core/theme';
import { LOCALES, useI18n } from '../../i18n';
import { Button } from '../../ui/Button';
import { Logo } from '../../ui/Logo';
import s from './auth.module.css';

/** Shared frame for login/setup/consent/device: ambient graph, brand, one focused column. */
export const AuthLayout = forwardRef<LoginGraphHandle, { children: ReactNode; leaving?: boolean }>(function AuthLayout({ children, leaving }, ref) {
  const { t, locale, setLocale } = useI18n();
  const { theme, toggle } = useTheme();
  const other = LOCALES.find((l) => l.value !== locale)!;
  return (
    <div className={s.screen}>
      <LoginGraph ref={ref} className={s.graph} />
      <div className={s.veil} />
      <div className={s.side} data-leaving={leaving}>
        <div className={s.brand}>
          <Logo size={26} />
        </div>
        {children}
        <div className={s.foot}>
          <Button size="sm" variant="ghost" icon="globe" onClick={() => setLocale(other.value)}>
            {other.label}
          </Button>
          <Button size="sm" variant="ghost" iconOnly icon={theme === 'dark' ? 'sun' : 'moon'} onClick={toggle}>
            {theme === 'dark' ? t.shell.themeLight : t.shell.themeDark}
          </Button>
        </div>
      </div>
      <div className={s.tagline} aria-hidden>
        <div className={s.taglineMain}>{t.auth.tagline}</div>
        <div className={s.taglineSub}>{t.auth.taglineSub}</div>
      </div>
    </div>
  );
});

export { s as authStyles };
