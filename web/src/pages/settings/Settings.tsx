import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client';
import { useApiMutation, useList } from '../../api/queries';
import type { ApiKey, ApiKeyScope, Locale, OidcProvider, User } from '../../api/types';
import { useAuth } from '../../core/auth';
import { formatRelative } from '../../core/format';
import { Ago } from '../../features/common';
import { LOCALES, useI18n } from '../../i18n';
import { AddressChip, Badge, Command, Skeleton } from '../../ui/bits';
import { Button } from '../../ui/Button';
import { Dialog, useConfirm } from '../../ui/Dialog';
import { Checkbox, Field, Input, Select, Switch } from '../../ui/Field';
import { Callout, Card, CardHeader, EmptyState, L, Page, PageHeader, Tabs } from '../../ui/layout';
import { QrCode } from '../../ui/QrCode';
import { useToast } from '../../ui/Toast';
import s from './settings.module.css';

type Tab = 'profile' | 'oidc' | 'apiKeys';

function ProfileTab() {
  const { t, setLocale } = useI18n();
  const p = t.settings;
  const toast = useToast();
  const { user, setUser } = useAuth();
  const [name, setName] = useState(user?.displayName ?? '');
  const [locale, setLoc] = useState<Locale>(user?.locale ?? (document.documentElement.lang as Locale) ?? 'en');
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [totpDisable, setTotpDisable] = useState(false);
  const [code, setCode] = useState('');
  const providers = useList<OidcProvider>(user?.role === 'admin' && user.source === 'oidc' ? '/oidc-providers' : null);

  const saveProfile = useApiMutation(() => api.patch<User>('/auth/me', { displayName: name, locale }));
  const savePw = useApiMutation(() => api.patch<User>('/auth/me', { password: pw.next, currentPassword: pw.current }));
  const startTotp = useApiMutation(() => api.post<{ secret: string; otpauthUrl: string }>('/auth/totp/setup'));
  const enableTotp = useApiMutation(() => api.post('/auth/totp/enable', { code }));
  const disableTotp = useApiMutation(() => api.post('/auth/totp/disable', { code }));
  if (!user) return null;
  const pwBad = pw.next.length > 0 && pw.next.length < 12;
  const pwMismatch = pw.confirm.length > 0 && pw.confirm !== pw.next;
  const provider = providers.data?.items.find((x) => x.id === user.oidcProviderId)?.name ?? p.password.oidcGeneric;

  return (
    <div className={s.stack}>
      <Card>
        <CardHeader title={p.profile.title} icon="user" />
        <form
          className={L.cardBody}
          onSubmit={(e) => {
            e.preventDefault();
            saveProfile.mutate(undefined, {
              onSuccess: (u) => {
                setUser(u);
                setLocale(locale);
                toast.ok(p.profile.saved);
              },
              onError: (err) => toast.error(t.common.actionFailed, err),
            });
          }}
        >
          <div className={L.formGrid}>
            <Field label={p.profile.name}>{(id) => <Input id={id} required value={name} onChange={(e) => setName(e.target.value)} />}</Field>
            <Field label={p.profile.email} hint={p.profile.emailHint}>
              {(id) => <Input id={id} value={user.email} disabled />}
            </Field>
            <Field label={p.profile.language}>
              {(id) => (
                <Select id={id} value={locale} onChange={(e) => setLoc(e.target.value as Locale)}>
                  {LOCALES.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
          <div className={s.actions}>
            <Button type="submit" variant="primary" loading={saveProfile.isPending}>
              {t.common.saveChanges}
            </Button>
          </div>
        </form>
      </Card>

      <Card>
        <CardHeader title={p.password.title} icon="lock" />
        {user.source === 'oidc' ? (
          <div className={L.cardBody}>
            <p className={L.secondary}>{p.password.oidc(provider)}</p>
          </div>
        ) : (
          <form
            className={L.cardBody}
            onSubmit={(e) => {
              e.preventDefault();
              if (pwBad || pwMismatch) return;
              savePw.mutate(undefined, {
                onSuccess: () => {
                  setPw({ current: '', next: '', confirm: '' });
                  toast.ok(p.password.changed);
                },
                onError: (err) => toast.error(t.common.actionFailed, err),
              });
            }}
          >
            <div className={L.formGrid}>
              <Field label={p.password.current} className={L.full}>
                {(id) => <Input id={id} type="password" autoComplete="current-password" required value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />}
              </Field>
              <Field label={p.password.next} hint={t.auth.setup.passwordHint} error={pwBad ? t.auth.setup.tooShort : undefined}>
                {(id, d) => <Input id={id} type="password" autoComplete="new-password" required aria-describedby={d} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />}
              </Field>
              <Field label={p.password.confirm} error={pwMismatch ? t.auth.setup.mismatch : undefined}>
                {(id, d) => <Input id={id} type="password" autoComplete="new-password" required aria-describedby={d} value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />}
              </Field>
            </div>
            <div className={s.actions}>
              <Button type="submit" loading={savePw.isPending} disabled={!pw.current || !pw.next || pwBad || pwMismatch}>
                {p.password.submit}
              </Button>
            </div>
          </form>
        )}
      </Card>

      {user.source === 'local' && (
        <Card>
          <CardHeader
            title={p.totp.title}
            icon="shieldCheck"
            actions={user.totpEnabled ? <Badge tone="ok">{t.common.enabled}</Badge> : <Badge>{t.common.disabled}</Badge>}
          />
          <div className={L.cardBody}>
            <div className={s.row}>
              <p className={L.secondary}>{user.totpEnabled ? p.totp.on : p.totp.off}</p>
              {user.totpEnabled ? (
                <Button
                  variant="dangerGhost"
                  onClick={() => {
                    setCode('');
                    setTotpDisable(true);
                  }}
                >
                  {p.totp.disable}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  icon="shieldCheck"
                  loading={startTotp.isPending}
                  onClick={() =>
                    startTotp.mutate(undefined, {
                      onSuccess: (r) => {
                        setCode('');
                        setTotpSetup(r);
                      },
                      onError: (e) => toast.error(t.common.actionFailed, e),
                    })
                  }
                >
                  {p.totp.enable}
                </Button>
              )}
            </div>
          </div>
        </Card>
      )}

      <Dialog
        open={!!totpSetup}
        onClose={() => setTotpSetup(null)}
        title={p.totp.setupTitle}
        description={p.totp.scan}
        width={520}
        onSubmit={() =>
          enableTotp.mutate(undefined, {
            onSuccess: () => {
              setUser({ ...user, totpEnabled: true });
              setTotpSetup(null);
              toast.ok(p.totp.enabled);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setTotpSetup(null)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={enableTotp.isPending} disabled={code.length !== 6}>
              {p.totp.verify}
            </Button>
          </>
        }
      >
        {totpSetup && (
          <div className={s.totp}>
            <QrCode value={totpSetup.otpauthUrl} label={p.totp.title} />
            <div className={s.totpSide}>
              <Field label={p.totp.secret}>{() => <AddressChip value={totpSetup.secret} />}</Field>
              <Field label={p.totp.code}>
                {(id) => (
                  <Input
                    id={id}
                    className={s.code}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    autoFocus
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                  />
                )}
              </Field>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog
        open={totpDisable}
        onClose={() => setTotpDisable(false)}
        title={p.totp.disableTitle}
        description={p.totp.disableText}
        width={420}
        onSubmit={() =>
          disableTotp.mutate(undefined, {
            onSuccess: () => {
              setUser({ ...user, totpEnabled: false });
              setTotpDisable(false);
              toast.ok(p.totp.disabled);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setTotpDisable(false)}>{t.common.cancel}</Button>
            <Button type="submit" variant="danger" loading={disableTotp.isPending} disabled={code.length !== 6}>
              {p.totp.disable}
            </Button>
          </>
        }
      >
        <Field label={p.totp.code}>
          {(id) => <Input id={id} className={s.code} inputMode="numeric" autoComplete="one-time-code" maxLength={6} autoFocus value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />}
        </Field>
      </Dialog>
    </div>
  );
}

type ProviderDraft = Omit<OidcProvider, 'id' | 'createdAt' | 'hasClientSecret' | 'scopes'> & { scopes: string; clientSecret: string };
const emptyProvider: ProviderDraft = { name: '', slug: '', issuer: '', clientId: '', clientSecret: '', scopes: 'openid profile email', groupsClaim: '', autoCreate: true, requireApproval: true, enabled: true };

function OidcTab({ createSignal }: { createSignal: number }) {
  const { t } = useI18n();
  const o = t.settings.oidc;
  const toast = useToast();
  const confirm = useConfirm();
  const q = useList<OidcProvider>('/oidc-providers');
  const [edit, setEdit] = useState<OidcProvider | null | undefined>(undefined);
  const [form, setForm] = useState<ProviderDraft>(emptyProvider);
  const save = useApiMutation(
    (body: Record<string, unknown>) => (edit ? api.patch(`/oidc-providers/${edit.id}`, body) : api.post('/oidc-providers', body)),
    ['/oidc-providers', '/auth/providers'],
  );
  const patch = useApiMutation(({ id, body }: { id: string; body: Partial<OidcProvider> }) => api.patch(`/oidc-providers/${id}`, body), ['/oidc-providers', '/auth/providers']);
  const del = useApiMutation((id: string) => api.del(`/oidc-providers/${id}`), ['/oidc-providers', '/auth/providers']);

  useEffect(() => {
    if (createSignal) {
      setForm(emptyProvider);
      setEdit(null);
    }
  }, [createSignal]);

  const open = (p: OidcProvider) => {
    setForm({
      name: p.name,
      slug: p.slug,
      issuer: p.issuer,
      clientId: p.clientId,
      clientSecret: '',
      scopes: p.scopes.join(' '),
      groupsClaim: p.groupsClaim ?? '',
      autoCreate: p.autoCreate,
      requireApproval: p.requireApproval,
      enabled: p.enabled,
    });
    setEdit(p);
  };
  const callback = (slug: string) => `${location.origin}/api/v1/auth/oidc/${slug || '<slug>'}/callback`;
  const items = q.data?.items ?? [];

  return (
    <div className={s.stack}>
      <p className={L.secondary}>{o.text}</p>
      {q.isPending && <Skeleton h={120} r={10} />}
      {!q.isPending && items.length === 0 && (
        <Card>
          <EmptyState title={o.empty} actions={<Button variant="primary" icon="plus" onClick={() => { setForm(emptyProvider); setEdit(null); }}>{o.add}</Button>} />
        </Card>
      )}
      {items.map((p) => (
        <Card key={p.id}>
          <CardHeader
            title={p.name}
            sub={<span className="mono">{p.slug}</span>}
            actions={
              <>
                <Switch label={o.enabled} checked={p.enabled} onChange={() => patch.mutate({ id: p.id, body: { enabled: !p.enabled } })} />
                <Button size="sm" icon="edit" onClick={() => open(p)}>
                  {t.common.edit}
                </Button>
                <Button
                  size="sm"
                  variant="dangerGhost"
                  iconOnly
                  icon="trash"
                  onClick={async () => {
                    if (!(await confirm({ title: o.confirmDelete(p.name), message: o.confirmDeleteText, danger: true, confirmLabel: t.common.remove }))) return;
                    del.mutate(p.id, { onSuccess: () => toast.ok(t.common.deleted), onError: (e) => toast.error(t.common.actionFailed, e) });
                  }}
                >
                  {t.common.remove}
                </Button>
              </>
            }
          />
          <div className={L.cardBody}>
            <dl className={L.dl}>
              <dt>{o.issuer}</dt>
              <dd className="mono">{p.issuer}</dd>
              <dt>{o.clientId}</dt>
              <dd className="mono">{p.clientId}</dd>
              <dt>{o.scopes}</dt>
              <dd className="mono">{p.scopes.join(' ')}</dd>
              <dt>{o.callback}</dt>
              <dd>
                <AddressChip value={callback(p.slug)} />
              </dd>
              <dt>{t.common.status}</dt>
              <dd className={L.chips}>
                {p.autoCreate && <Badge tone="outline">{o.flags.auto}</Badge>}
                {p.requireApproval && <Badge tone="outline">{o.flags.approval}</Badge>}
                {p.groupsClaim && <Badge tone="outline">{o.flags.groups(p.groupsClaim)}</Badge>}
              </dd>
            </dl>
          </div>
        </Card>
      ))}
      <Dialog
        open={edit !== undefined}
        onClose={() => setEdit(undefined)}
        title={edit ? o.editTitle : o.createTitle}
        width={620}
        onSubmit={() => {
          // explicit field list: the server rejects unknown properties (id, createdAt, hasClientSecret …)
          const body: Record<string, unknown> = {
            name: form.name,
            issuer: form.issuer,
            clientId: form.clientId,
            scopes: form.scopes.split(/\s+/).filter(Boolean),
            groupsClaim: form.groupsClaim || undefined,
            autoCreate: form.autoCreate,
            requireApproval: form.requireApproval,
            enabled: form.enabled,
            ...(edit ? {} : { slug: form.slug }),
            ...(form.clientSecret ? { clientSecret: form.clientSecret } : {}),
          };
          save.mutate(
            body,
            {
              onSuccess: () => {
                toast.ok(o.saved);
                setEdit(undefined);
              },
              onError: (e) => toast.error(t.common.actionFailed, e),
            },
          );
        }}
        footer={
          <>
            <Button onClick={() => setEdit(undefined)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!form.name || !form.slug || !form.issuer || !form.clientId}>
              {t.common.save}
            </Button>
          </>
        }
      >
        <div className={L.formGrid}>
          <Field label={o.name}>{(id) => <Input id={id} required autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
          <Field label={o.slug}>
            {(id) => <Input id={id} mono required disabled={!!edit} value={form.slug} onChange={(e) => setForm({ ...form, slug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} />}
          </Field>
          <Field label={o.issuer} className={L.full}>
            {(id) => <Input id={id} mono required type="url" placeholder="https://auth.example.org/realms/main" value={form.issuer} onChange={(e) => setForm({ ...form, issuer: e.target.value })} />}
          </Field>
          <Field label={o.clientId}>{(id) => <Input id={id} mono required value={form.clientId} onChange={(e) => setForm({ ...form, clientId: e.target.value })} />}</Field>
          <Field label={o.clientSecret} optional={edit?.hasClientSecret ? o.secretSet : undefined}>
            {(id) => <Input id={id} mono type="password" autoComplete="off" value={form.clientSecret} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} />}
          </Field>
          <Field label={o.scopes} hint={o.scopesHint}>
            {(id, d) => <Input id={id} mono aria-describedby={d} value={form.scopes} onChange={(e) => setForm({ ...form, scopes: e.target.value })} />}
          </Field>
          <Field label={o.groupsClaim} hint={o.groupsClaimHint} optional={t.common.optional}>
            {(id, d) => <Input id={id} mono aria-describedby={d} placeholder="groups" value={form.groupsClaim ?? ''} onChange={(e) => setForm({ ...form, groupsClaim: e.target.value })} />}
          </Field>
          <Field label={o.callback} className={L.full}>
            {() => <Command value={callback(form.slug)} prompt="" />}
          </Field>
          <div className={L.full} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Checkbox label={o.autoCreate} checked={form.autoCreate} onChange={(e) => setForm({ ...form, autoCreate: e.target.checked })} />
            <Checkbox label={o.requireApproval} hint={o.requireApprovalHint} checked={form.requireApproval} onChange={(e) => setForm({ ...form, requireApproval: e.target.checked })} />
            <Checkbox label={o.enabled} checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
          </div>
        </div>
      </Dialog>
    </div>
  );
}

const KEY_EXPIRY: Record<string, number | null> = { '30d': 30, '90d': 90, never: null };

/** `claude mcp add` for the admin MCP endpoint (contracts §8). */
const mcpCommand = (token: string) => `claude mcp add --transport http warrener ${location.origin}/api/v1/mcp --header "Authorization: Bearer ${token}"`;

function ApiKeysTab({ createSignal }: { createSignal: number }) {
  const { t } = useI18n();
  const k = t.settings.apiKeys;
  const toast = useToast();
  const confirm = useConfirm();
  const q = useList<ApiKey>('/api-keys');
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: '', scopes: ['read'] as ApiKeyScope[], expiry: '90d' });
  const [created, setCreated] = useState<ApiKey | null>(null);
  const create = useApiMutation(() => {
    const days = KEY_EXPIRY[form.expiry];
    return api.post<ApiKey>('/api-keys', { name: form.name, scopes: form.scopes, expiresAt: days ? new Date(Date.now() + days * 86400_000).toISOString() : undefined });
  }, ['/api-keys']);
  const revoke = useApiMutation((id: string) => api.del(`/api-keys/${id}`), ['/api-keys']);

  useEffect(() => {
    if (createSignal) {
      setForm({ name: '', scopes: ['read'], expiry: '90d' });
      setCreated(null);
      setOpen(true);
    }
  }, [createSignal]);

  const items = q.data?.items ?? [];
  return (
    <div className={s.stack}>
      <p className={L.secondary}>{k.text}</p>
      <Card>
        {!q.isPending && items.length === 0 ? (
          <EmptyState art={false} title={k.empty} />
        ) : (
          <div className={L.tableWrap}>
            <table className={L.table}>
              <thead>
                <tr>
                  <th>{k.cols.name}</th>
                  <th className={L.hideSm}>{k.cols.key}</th>
                  <th>{k.cols.scopes}</th>
                  <th className={L.hideMd}>{k.cols.expires}</th>
                  <th className={L.hideSm}>{k.cols.lastUsed}</th>
                  <th aria-label={t.common.actions} />
                </tr>
              </thead>
              <tbody>
                {items.map((x) => (
                  <tr key={x.id}>
                    <td className={L.cellTitle}>{x.name}</td>
                    <td className={L.hideSm}>
                      <AddressChip value={`${x.prefix}…`} noCopy />
                    </td>
                    <td>
                      <div className={L.chips}>
                        {x.scopes.map((sc) => (
                          <Badge key={sc} tone={sc === 'admin' ? 'warn' : 'outline'}>
                            {k.scopes[sc]}
                          </Badge>
                        ))}
                      </div>
                    </td>
                    <td className={`${L.hideMd} ${L.secondary}`}>{x.expiresAt ? formatRelative(x.expiresAt) : t.keys.form.expiry.never}</td>
                    <td className={`${L.hideSm} ${L.secondary}`}>
                      <Ago iso={x.lastUsedAt} />
                    </td>
                    <td>
                      <div className={L.rowActions}>
                        <Button
                          size="sm"
                          variant="dangerGhost"
                          onClick={async () => {
                            if (!(await confirm({ title: k.confirmRevoke(x.name), message: k.confirmRevokeText, danger: true, confirmLabel: t.common.revoke }))) return;
                            revoke.mutate(x.id, { onSuccess: () => toast.ok(k.revoked), onError: (e) => toast.error(t.common.actionFailed, e) });
                          }}
                        >
                          {t.common.revoke}
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card>
        <CardHeader title={k.mcp.title} icon="terminal" />
        <div className={L.cardBody} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p className={L.secondary}>{k.mcp.text}</p>
          <Command value={mcpCommand('wrn_…')} />
          <p className={L.secondary}>{k.mcp.hint}</p>
        </div>
      </Card>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={created ? k.createdTitle : k.createTitle}
        width={560}
        onSubmit={created ? undefined : () => create.mutate(undefined, { onSuccess: (r) => setCreated(r), onError: (e) => toast.error(t.common.actionFailed, e) })}
        footer={
          created ? (
            <Button variant="primary" icon="check" onClick={() => setOpen(false)}>
              {t.common.done}
            </Button>
          ) : (
            <>
              <Button onClick={() => setOpen(false)}>{t.common.cancel}</Button>
              <Button type="submit" variant="primary" loading={create.isPending} disabled={!form.name || !form.scopes.length}>
                {t.common.create}
              </Button>
            </>
          )
        }
      >
        {created?.token ? (
          <>
            <Callout tone="warn" icon="lock">
              {k.once}
            </Callout>
            <Command value={created.token} prompt="" />
            <Field label={k.example}>{() => <Command value={`curl -H "Authorization: Bearer ${created.token}" ${location.origin}/api/v1/peers`} />}</Field>
            <Field label={k.mcp.title} hint={k.mcp.createdHint}>
              {() => <Command value={mcpCommand(created.token!)} />}
            </Field>
          </>
        ) : (
          <>
            <Field label={k.name}>{(id) => <Input id={id} required autoFocus placeholder="terraform" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
            <Field label={k.cols.scopes}>
              {() => (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {(['read', 'write', 'admin'] as const).map((sc) => (
                    <Checkbox
                      key={sc}
                      label={k.scopes[sc]}
                      hint={k.scopeHint[sc]}
                      checked={form.scopes.includes(sc)}
                      onChange={(e) => setForm({ ...form, scopes: e.target.checked ? [...form.scopes, sc] : form.scopes.filter((x) => x !== sc) })}
                    />
                  ))}
                </div>
              )}
            </Field>
            <Field label={k.expires}>
              {(id) => (
                <Select id={id} value={form.expiry} onChange={(e) => setForm({ ...form, expiry: e.target.value })}>
                  {Object.keys(KEY_EXPIRY).map((x) => (
                    <option key={x} value={x}>
                      {t.keys.form.expiry[x]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </>
        )}
      </Dialog>
    </div>
  );
}

export function SettingsPage() {
  const { t } = useI18n();
  const st = t.settings;
  const { isAdmin } = useAuth();
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab') as Tab | null;
  const tab: Tab = isAdmin && raw && ['oidc', 'apiKeys'].includes(raw) ? raw : 'profile';
  const [signal, setSignal] = useState(0);
  return (
    <Page>
      <PageHeader
        title={st.title}
        actions={
          tab === 'oidc' ? (
            <Button variant="primary" icon="plus" onClick={() => setSignal((x) => x + 1)}>
              {st.oidc.add}
            </Button>
          ) : tab === 'apiKeys' ? (
            <Button variant="primary" icon="plus" onClick={() => setSignal((x) => x + 1)}>
              {st.apiKeys.add}
            </Button>
          ) : undefined
        }
      />
      {isAdmin && (
        <Tabs
          label={st.title}
          value={tab}
          onChange={(v) => {
            setSignal(0);
            setParams(v === 'profile' ? {} : { tab: v }, { replace: true });
          }}
          tabs={[
            { value: 'profile', label: st.tabs.profile },
            { value: 'oidc', label: st.tabs.oidc },
            { value: 'apiKeys', label: st.tabs.apiKeys },
          ]}
        />
      )}
      {tab === 'profile' && <ProfileTab />}
      {tab === 'oidc' && <OidcTab createSignal={signal} />}
      {tab === 'apiKeys' && <ApiKeysTab createSignal={signal} />}
    </Page>
  );
}
