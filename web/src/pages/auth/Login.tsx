import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { api, ApiError, errorMessage } from '../../api/client';
import { useApi } from '../../api/queries';
import type { AuthProviders, User } from '../../api/types';
import type { LoginGraphHandle } from '../../canvas/LoginGraph';
import { useAuth } from '../../core/auth';
import { withViewTransition } from '../../core/motion';
import { useT } from '../../i18n';
import { Button } from '../../ui/Button';
import { Field, Input } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { Callout } from '../../ui/layout';
import { AuthLayout } from './AuthLayout';
import { followReturnTo, safeReturnTo } from './returnTo';
import s from './auth.module.css';

export function LoginPage() {
  const t = useT();
  const l = t.auth.login;
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { user, setUser } = useAuth();
  const graph = useRef<LoginGraphHandle>(null);
  const returnTo = safeReturnTo(params.get('returnTo'));
  const providers = useApi<AuthProviders>('/auth/providers');
  const setup = useApi<{ needsSetup: boolean }>('/setup/status');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [step, setStep] = useState<'creds' | 'totp'>('creds');
  const oidcErr = params.get('error');
  const [error, setError] = useState<string | null>(
    !oidcErr ? null : oidcErr === 'pending_approval' ? l.pending : oidcErr === 'account_disabled' ? l.disabledAccount : l.oidcError,
  );
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (setup.data?.needsSetup) navigate('/setup', { replace: true });
  }, [setup.data, navigate]);

  // Already signed in (e.g. coming back from OIDC): continue straight away.
  useEffect(() => {
    if (user && !leaving) finish(user, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  function finish(u: User, animate: boolean) {
    const go = () => {
      setUser(u);
      if (returnTo) followReturnTo(returnTo, navigate);
      else withViewTransition(() => navigate('/', { replace: true }));
    };
    if (!animate) return go();
    setLeaving(true);
    void graph.current?.converge().then(go);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api.post<{ user: User }>('/auth/login', { email, password, ...(step === 'totp' ? { totp } : {}) });
      finish(res.user, true);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'TOTP_REQUIRED') {
        setStep('totp');
      } else if (err instanceof ApiError && err.code === 'ACCOUNT_PENDING') {
        setError(l.pending);
      } else if (err instanceof ApiError && err.code === 'ACCOUNT_DISABLED') {
        setError(l.disabledAccount);
      } else if (err instanceof ApiError && (err.status === 401 || err.status === 400)) {
        setError(step === 'totp' ? l.totpInvalid : l.invalid);
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  }

  const p = providers.data;
  const oidcReturn = returnTo ? (returnTo.startsWith('#') ? `/${returnTo}` : returnTo) : '/';
  return (
    <AuthLayout ref={graph} leaving={leaving}>
      <div className={s.card} key={step}>
        <div className={s.head}>
          <h1 className={s.title}>{step === 'creds' ? l.title : l.totpTitle}</h1>
          <p className={s.sub}>{step === 'creds' ? l.subtitle : l.totpText}</p>
        </div>
        {error && (
          <Callout tone="error" icon="alert">
            {error}
          </Callout>
        )}
        {step === 'creds' ? (
          <>
            {(p?.localLogin ?? true) ? (
              <form className={s.form} onSubmit={submit}>
                <Field label={l.email}>
                  {(id) => <Input id={id} type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />}
                </Field>
                <Field label={l.password}>
                  {(id) => <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />}
                </Field>
                <Button type="submit" variant="primary" loading={busy || leaving}>
                  {l.submit}
                </Button>
              </form>
            ) : (
              <p className={s.sub}>{l.noLocal}</p>
            )}
            {!!p?.providers.length && (
              <>
                {p.localLogin && <div className={s.divider}>{l.or}</div>}
                <div className={s.providers}>
                  {p.providers.map((pr) => (
                    <a key={pr.slug} className={s.provider} href={`/api/v1/auth/oidc/${encodeURIComponent(pr.slug)}/start?returnTo=${encodeURIComponent(oidcReturn)}`}>
                      <Icon name="key" size={16} />
                      {l.continueWith(pr.name)}
                    </a>
                  ))}
                </div>
              </>
            )}
            {import.meta.env.VITE_MOCK === '1' && <div className={s.demo}>{l.demoHint}</div>}
          </>
        ) : (
          <form className={s.form} onSubmit={submit}>
            <Field label={l.totpCode}>
              {(id) => (
                <Input
                  id={id}
                  className={s.totp}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  autoFocus
                  value={totp}
                  onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))}
                />
              )}
            </Field>
            <Button type="submit" variant="primary" loading={busy || leaving} disabled={totp.length !== 6}>
              {l.verify}
            </Button>
            <Button
              variant="ghost"
              icon="chevronLeft"
              onClick={() => {
                setStep('creds');
                setTotp('');
                setError(null);
              }}
            >
              {l.useOther}
            </Button>
          </form>
        )}
      </div>
    </AuthLayout>
  );
}
