import { useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api, ApiError, errorMessage } from '../../api/client';
import type { DeviceCodeInfo } from '../../api/types';
import { formatRelative } from '../../core/format';
import { useAuth } from '../../core/auth';
import { useT } from '../../i18n';
import { Button } from '../../ui/Button';
import { Field, Input } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { Callout } from '../../ui/layout';
import { AuthLayout } from './AuthLayout';
import s from './auth.module.css';

function normalise(raw: string): string {
  const c = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export function DevicePage() {
  const t = useT();
  const l = t.auth.device;
  const { user } = useAuth();
  const [params] = useSearchParams();
  const [code, setCode] = useState(() => normalise(params.get('user_code') ?? params.get('code') ?? ''));
  const [info, setInfo] = useState<DeviceCodeInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<'approved' | 'denied' | null>(null);

  async function lookup(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setInfo(await api.get<DeviceCodeInfo>(`/oauth/device/${encodeURIComponent(code)}`));
    } catch (err) {
      setError(err instanceof ApiError && (err.status === 404 || err.status === 400) ? l.invalid : errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function answer(approve: boolean) {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/oauth/device/${encodeURIComponent(code)}`, { approve });
      setDone(approve ? 'approved' : 'denied');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthLayout>
      <div className={s.card} key={done ?? (info ? 'confirm' : 'enter')}>
        {done ? (
          <div className={s.result}>
            <span className={s.resultIcon} data-tone={done === 'denied' ? 'error' : undefined}>
              <Icon name={done === 'approved' ? 'check' : 'x'} size={22} strokeWidth={2} />
            </span>
            <h1 className={s.title}>{done === 'approved' ? l.approvedTitle : l.deniedTitle}</h1>
            <p className={s.sub}>{done === 'approved' ? l.approvedText : l.deniedText}</p>
          </div>
        ) : !info ? (
          <>
            <div className={s.head}>
              <h1 className={s.title}>{l.title}</h1>
              <p className={s.sub}>{l.text}</p>
            </div>
            {error && (
              <Callout tone="error" icon="alert">
                {error}
              </Callout>
            )}
            <form className={s.form} onSubmit={lookup}>
              <Field label={l.code}>
                {(id) => (
                  <Input
                    id={id}
                    className={s.codeInput}
                    placeholder="ABCD-EFGH"
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    value={code}
                    onChange={(e) => setCode(normalise(e.target.value))}
                  />
                )}
              </Field>
              <Button type="submit" variant="primary" loading={busy} disabled={code.length !== 9}>
                {l.lookup}
              </Button>
            </form>
          </>
        ) : (
          <>
            <div className={s.head}>
              <h1 className={s.title}>{l.confirmTitle}</h1>
              <p className={s.sub}>{l.confirmText(info.clientName)}</p>
            </div>
            <div className={s.facts}>
              <div className={s.fact}>
                <Icon name="key" size={16} />
                <span className={s.factLabel}>{l.code}</span>
                <code className={s.factValue}>{code}</code>
              </div>
              <div className={s.fact}>
                <Icon name="terminal" size={16} />
                <span className={s.factLabel}>Client</span>
                <span className={s.factValue}>{info.clientName}</span>
              </div>
              <div className={s.fact}>
                <Icon name="clock" size={16} />
                <span className={s.factLabel}>{l.requested}</span>
                <span className={s.factValue}>{formatRelative(info.requestedAt)}</span>
              </div>
              <div className={s.fact}>
                <Icon name="user" size={16} />
                <span className={s.factLabel}>{t.auth.consent.account}</span>
                <span className={s.factValue}>{user?.email}</span>
              </div>
            </div>
            <Callout tone="warn" icon="alert">
              {l.phishing}
            </Callout>
            {error && (
              <Callout tone="error" icon="alert">
                {error}
              </Callout>
            )}
            <div className={s.row}>
              <Button onClick={() => answer(false)} disabled={busy}>
                {l.deny}
              </Button>
              <Button variant="primary" onClick={() => answer(true)} loading={busy}>
                {l.approve}
              </Button>
            </div>
          </>
        )}
      </div>
    </AuthLayout>
  );
}
