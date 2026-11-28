import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, errorMessage } from '../../api/client';
import { useApi } from '../../api/queries';
import type { ConsentRequest } from '../../api/types';
import { useAuth } from '../../core/auth';
import { useT } from '../../i18n';
import { Button, ButtonLink } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Callout } from '../../ui/layout';
import { Skeleton } from '../../ui/bits';
import { AuthLayout } from './AuthLayout';
import s from './auth.module.css';

export function ConsentPage() {
  const t = useT();
  const l = t.auth.consent;
  const { user } = useAuth();
  const [params] = useSearchParams();
  const request = params.get('request');
  const info = useApi<ConsentRequest>(request ? `/oauth/consent/${encodeURIComponent(request)}` : null, undefined, { retry: false });
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [done, setDone] = useState<'approved' | 'denied' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // An app redirect (Warrener for Android: custom URI scheme) instead of a loopback listener.
  const [appReturn, setAppReturn] = useState<string | null>(null);

  async function answer(approve: boolean) {
    if (!request) return;
    setBusy(approve ? 'approve' : 'deny');
    setError(null);
    try {
      const res = await api.post<{ redirectTo: string }>(`/oauth/consent/${encodeURIComponent(request)}`, {
        approve,
        hostname: info.data?.hostname ?? undefined,
      });
      setDone(approve ? 'approved' : 'denied');
      // The redirect goes to the client's loopback listener (127.0.0.1), which completes the flow, or (Android)
      // to the app's URI scheme: navigate at once while the click still counts as a user gesture (browsers block
      // external protocols otherwise) and keep a link for when they did anyway.
      if (res.redirectTo && !res.redirectTo.startsWith('mock:')) {
        if (/^https?:/.test(res.redirectTo)) window.setTimeout(() => window.location.assign(res.redirectTo), 600);
        else {
          setAppReturn(res.redirectTo);
          window.location.assign(res.redirectTo);
        }
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const client = info.data?.clientName ?? info.data?.clientId ?? '…';
  return (
    <AuthLayout>
      <div className={s.card}>
        {done ? (
          <div className={s.result}>
            <span className={s.resultIcon} data-tone={done === 'denied' ? 'error' : undefined}>
              <Icon name={done === 'approved' ? 'check' : 'x'} size={22} strokeWidth={2} />
            </span>
            <h1 className={s.title}>{done === 'approved' ? l.approvedTitle : l.deniedTitle}</h1>
            <p className={s.sub}>{done === 'approved' ? l.approvedText : l.deniedText}</p>
            {appReturn && (
              <ButtonLink href={appReturn} variant="primary" icon="external">
                {l.returnToApp}
              </ButtonLink>
            )}
          </div>
        ) : !request || info.isError ? (
          <>
            <h1 className={s.title}>{l.title}</h1>
            <Callout tone="error" icon="alert">
              {info.error ? errorMessage(info.error) + ' — ' : ''}
              {l.missing}
            </Callout>
          </>
        ) : (
          <>
            <div className={s.head}>
              <h1 className={s.title}>{l.title}</h1>
              <p className={s.sub}>{info.data ? l.text(client) : <Skeleton w="80%" h={14} />}</p>
            </div>
            <div className={s.facts}>
              {(info.isPending || info.data?.hostname) && (
                <div className={s.fact}>
                  <Icon name={info.data?.clientId === 'warrener-android' ? 'phone' : 'monitor'} size={16} />
                  <span className={s.factLabel}>{l.host}</span>
                  <span className={s.factValue}>{info.isPending ? <Skeleton w={120} /> : <code>{info.data?.hostname}</code>}</span>
                </div>
              )}
              {info.data?.redirectUri && (
                <div className={s.fact}>
                  <Icon name="external" size={16} />
                  <span className={s.factLabel}>{l.returnsTo}</span>
                  <code className={s.factValue}>{info.data.redirectUri}</code>
                </div>
              )}
              <div className={s.fact}>
                <Icon name="terminal" size={16} />
                <span className={s.factLabel}>Client</span>
                <span className={s.factValue}>{info.isPending ? <Skeleton w={140} /> : client}</span>
              </div>
              <div className={s.fact}>
                <Icon name="user" size={16} />
                <span className={s.factLabel}>{l.account}</span>
                <span className={s.factValue}>{user?.email}</span>
              </div>
            </div>
            <div>
              <div className={s.sub} style={{ marginBottom: 8, fontWeight: 560, color: 'var(--text)' }}>
                {l.scopes}
              </div>
              <ul className={s.scopes}>
                {l.scopeList.map((x) => (
                  <li key={x}>
                    <Icon name="check" size={14} strokeWidth={2} />
                    {x}
                  </li>
                ))}
              </ul>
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
              <Button onClick={() => answer(false)} loading={busy === 'deny'} disabled={!!busy}>
                {l.deny}
              </Button>
              <Button variant="primary" onClick={() => answer(true)} loading={busy === 'approve'} disabled={!!busy || !info.data}>
                {l.approve}
              </Button>
            </div>
          </>
        )}
      </div>
    </AuthLayout>
  );
}
