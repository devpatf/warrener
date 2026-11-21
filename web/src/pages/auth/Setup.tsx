import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/queries';
import type { User } from '../../api/types';
import type { LoginGraphHandle } from '../../canvas/LoginGraph';
import { useAuth } from '../../core/auth';
import { useT } from '../../i18n';
import { Badge } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Field, Input } from '../../ui/Field';
import { Callout } from '../../ui/layout';
import { AuthLayout } from './AuthLayout';
import s from './auth.module.css';

export function SetupPage() {
  const t = useT();
  const l = t.auth.setup;
  const navigate = useNavigate();
  const { setUser } = useAuth();
  const graph = useRef<LoginGraphHandle>(null);
  const status = useApi<{ needsSetup: boolean }>('/setup/status');
  const [form, setForm] = useState({ displayName: '', email: '', password: '', confirm: '' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    if (status.data && !status.data.needsSetup) navigate('/login', { replace: true });
  }, [status.data, navigate]);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const tooShort = form.password.length > 0 && form.password.length < 12;
  const mismatch = form.confirm.length > 0 && form.confirm !== form.password;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (form.password.length < 12 || form.password !== form.confirm) return;
    setBusy(true);
    setError(null);
    try {
      const user = await api.post<User>('/setup', { email: form.email, displayName: form.displayName, password: form.password });
      setLeaving(true);
      await graph.current?.converge();
      setUser(user);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout ref={graph} leaving={leaving}>
      <div className={s.card}>
        <div className={s.head}>
          <div>
            <Badge tone="signal">{l.step}</Badge>
          </div>
          <h1 className={s.title}>{l.title}</h1>
          <p className={s.sub}>{l.subtitle}</p>
        </div>
        {error && (
          <Callout tone="error" icon="alert">
            {error}
          </Callout>
        )}
        <form className={s.form} onSubmit={submit}>
          <Field label={l.displayName}>{(id) => <Input id={id} required autoFocus autoComplete="name" value={form.displayName} onChange={set('displayName')} />}</Field>
          <Field label={l.email}>{(id) => <Input id={id} type="email" required autoComplete="email" value={form.email} onChange={set('email')} />}</Field>
          <Field label={l.password} hint={l.passwordHint} error={tooShort ? l.tooShort : undefined}>
            {(id, d) => <Input id={id} type="password" required autoComplete="new-password" aria-describedby={d} aria-invalid={tooShort} value={form.password} onChange={set('password')} />}
          </Field>
          <Field label={l.confirm} error={mismatch ? l.mismatch : undefined}>
            {(id, d) => <Input id={id} type="password" required autoComplete="new-password" aria-describedby={d} aria-invalid={mismatch} value={form.confirm} onChange={set('confirm')} />}
          </Field>
          <Button type="submit" variant="primary" loading={busy || leaving}>
            {l.submit}
          </Button>
        </form>
      </div>
    </AuthLayout>
  );
}
