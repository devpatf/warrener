import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../api/client';
import { useApiMutation, useList } from '../api/queries';
import type { Group, OidcProvider, Role, User, UserStatus } from '../api/types';
import { useAuth } from '../core/auth';
import { Ago, useGroupMap } from '../features/common';
import { useT } from '../i18n';
import { Avatar, Badge, Skeleton } from '../ui/bits';
import { Button } from '../ui/Button';
import { Dialog, useConfirm } from '../ui/Dialog';
import { Checkbox, Field, Input, Segmented, Select, Textarea } from '../ui/Field';
import { Icon } from '../ui/Icon';
import { Callout, Card, EmptyState, L, Page, PageHeader, Tabs } from '../ui/layout';
import { Menu } from '../ui/Menu';
import { useToast } from '../ui/Toast';

type StatusFilter = 'all' | UserStatus;

function UserDialog({ user, open, onClose, groups }: { user: User | null; open: boolean; onClose: () => void; groups: Group[] }) {
  const t = useT();
  const f = t.users.form;
  const toast = useToast();
  const isNew = !user;
  const [form, setForm] = useState({ email: '', displayName: '', role: 'member' as Role, password: '', status: 'active' as UserStatus, groupIds: [] as string[] });
  useEffect(() => {
    if (open)
      setForm({
        email: user?.email ?? '',
        displayName: user?.displayName ?? '',
        role: user?.role ?? 'member',
        password: '',
        status: user?.status ?? 'active',
        groupIds: user?.groupIds ?? [],
      });
  }, [open, user]);
  const save = useApiMutation(
    () =>
      isNew
        ? api.post<User>('/users', { email: form.email, displayName: form.displayName, role: form.role, password: form.password || undefined })
        : api.patch<User>(`/users/${user!.id}`, {
            displayName: form.displayName,
            role: form.role,
            status: form.status,
            groupIds: form.groupIds,
            ...(form.password ? { password: form.password } : {}),
          }),
    ['/users', '/groups'],
  );
  const pwBad = !!form.password && form.password.length < 12;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={isNew ? f.addTitle : f.editTitle}
      description={isNew ? f.addText : user?.email}
      width={560}
      onSubmit={() =>
        !pwBad &&
        save.mutate(undefined, {
          onSuccess: (u) => {
            toast.ok(isNew ? f.created(u.displayName) : f.saved);
            onClose();
          },
          onError: (e) => toast.error(t.common.actionFailed, e),
        })
      }
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button type="submit" variant="primary" loading={save.isPending} disabled={pwBad || !form.displayName || (isNew && !form.email)}>
            {isNew ? t.common.create : t.common.save}
          </Button>
        </>
      }
    >
      <div className={L.formGrid}>
        {isNew && (
          <Field label={f.email} className={L.full}>
            {(id) => <Input id={id} type="email" required autoFocus value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />}
          </Field>
        )}
        <Field label={f.name} className={L.full}>
          {(id) => <Input id={id} required value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />}
        </Field>
        <Field label={f.role} hint={f.roleHint[form.role]} className={L.full}>
          {() => (
            <Segmented
              label={f.role}
              value={form.role}
              onChange={(v) => setForm({ ...form, role: v })}
              options={[
                { value: 'member', label: t.common.roles.member },
                { value: 'admin', label: t.common.roles.admin },
              ]}
            />
          )}
        </Field>
        {!isNew && (
          <Field label={f.status}>
            {(id) => (
              <Select id={id} value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as UserStatus })}>
                {(['active', 'pending', 'disabled'] as const).map((s) => (
                  <option key={s} value={s}>
                    {t.common.userStatus[s]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {(isNew || user?.source === 'local') && (
          <Field label={isNew ? f.password : f.newPassword} hint={isNew ? f.passwordHint : f.newPasswordHint} error={pwBad ? f.passwordHint : undefined} optional={t.common.optional}>
            {(id, d) => <Input id={id} type="password" autoComplete="new-password" aria-describedby={d} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />}
          </Field>
        )}
        {!isNew && groups.length > 0 && (
          <Field label={f.groups} className={L.full}>
            {() => (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 8 }}>
                {groups.map((g) => (
                  <Checkbox
                    key={g.id}
                    label={g.name}
                    checked={form.groupIds.includes(g.id)}
                    onChange={(e) => setForm({ ...form, groupIds: e.target.checked ? [...form.groupIds, g.id] : form.groupIds.filter((x) => x !== g.id) })}
                  />
                ))}
              </div>
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

function UsersTab() {
  const t = useT();
  const u = t.users;
  const toast = useToast();
  const confirm = useConfirm();
  const { user: me } = useAuth();
  const [params, setParams] = useSearchParams();
  const q = useList<User>('/users');
  const groups = useGroupMap();
  const providers = useList<OidcProvider>('/oidc-providers');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [edit, setEdit] = useState<User | null | undefined>(undefined);
  const patch = useApiMutation(({ id, body }: { id: string; body: Partial<User> }) => api.patch<User>(`/users/${id}`, body), ['/users']);
  const del = useApiMutation((id: string) => api.del(`/users/${id}`), ['/users', '/groups']);

  useEffect(() => {
    if (params.get('new')) {
      setEdit(null);
      setParams({}, { replace: true });
    }
    const uid = params.get('user');
    if (uid && q.data) {
      const found = q.data.items.find((x) => x.id === uid);
      if (found) setEdit(found);
      setParams({}, { replace: true });
    }
  }, [params, setParams, q.data]);

  const all = useMemo(() => q.data?.items ?? [], [q.data]);
  const pending = all.filter((x) => x.status === 'pending');
  const filtered = all.filter(
    (x) => (status === 'all' || x.status === status) && (!search || (x.displayName + ' ' + x.email).toLowerCase().includes(search.toLowerCase())),
  );
  const provName = (id?: string | null) => providers.data?.items.find((p) => p.id === id)?.name ?? 'OIDC';

  return (
    <>
      {pending.length > 0 && (
        <Callout icon="users">
          <span>{u.pendingCallout(pending.length)}</span>
        </Callout>
      )}
      <div className={L.toolbar}>
        <div className={L.grow}>
          <Input icon="search" placeholder={u.search} value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t.common.search} />
        </div>
        <Segmented
          label={t.common.status}
          value={status}
          onChange={setStatus}
          options={(['all', 'active', 'pending', 'disabled'] as const).map((v) => ({ value: v, label: u.status[v], count: v === 'all' ? all.length : all.filter((x) => x.status === v).length }))}
        />
      </div>
      <Card>
        <div className={L.tableWrap}>
          <table className={L.table}>
            <thead>
              <tr>
                <th>{u.cols.user}</th>
                <th>{u.cols.role}</th>
                <th className={L.hideSm}>{u.cols.source}</th>
                <th className={L.hideMd}>{u.cols.groups}</th>
                <th className={L.hideSm}>{u.cols.status}</th>
                <th className={L.hideMd}>{u.cols.lastLogin}</th>
                <th aria-label={t.common.actions} />
              </tr>
            </thead>
            <tbody>
              {q.isPending &&
                [0, 1, 2, 3, 4].map((i) => (
                  <tr key={i}>
                    <td colSpan={7}>
                      <Skeleton h={28} />
                    </td>
                  </tr>
                ))}
              {filtered.map((x) => (
                <tr key={x.id} data-clickable="true" data-dim={x.status === 'disabled'} onClick={() => setEdit(x)}>
                  <td>
                    <div className={L.cellMain}>
                      <Avatar name={x.displayName} />
                      <div className={L.stack}>
                        <span className={L.cellTitle}>
                          {x.displayName}
                          {x.totpEnabled && <Icon name="lock" size={12} style={{ marginLeft: 6, color: 'var(--text-3)', verticalAlign: '-1px' }} aria-label="2FA" />}
                        </span>
                        <span className={L.cellSub}>{x.email}</span>
                      </div>
                    </div>
                  </td>
                  <td>
                    <Badge tone={x.role === 'admin' ? 'signal' : 'neutral'}>{t.common.roles[x.role]}</Badge>
                  </td>
                  <td className={`${L.hideSm} ${L.secondary} ${L.nowrap}`}>{x.source === 'oidc' ? provName(x.oidcProviderId) : t.common.sources.local}</td>
                  <td className={L.hideMd}>
                    <div className={L.chips}>
                      {x.groupIds.map((g) => (
                        <Badge key={g} tone="outline">
                          {groups.map.get(g)?.name ?? '…'}
                        </Badge>
                      ))}
                    </div>
                  </td>
                  <td className={L.hideSm}>
                    <Badge tone={x.status === 'active' ? 'ok' : x.status === 'pending' ? 'warn' : 'error'}>{t.common.userStatus[x.status]}</Badge>
                  </td>
                  <td className={`${L.hideMd} ${L.secondary} ${L.nowrap}`}>
                    <Ago iso={x.lastLoginAt} />
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <div className={L.rowActions}>
                      {x.status === 'pending' && (
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => patch.mutate({ id: x.id, body: { status: 'active' } }, { onSuccess: () => toast.ok(u.approved(x.displayName)) })}
                        >
                          {u.approve}
                        </Button>
                      )}
                      <Menu
                        items={[
                          { label: u.actions.edit, icon: 'edit', onSelect: () => setEdit(x) },
                          x.status === 'disabled'
                            ? { label: u.actions.enable, icon: 'power', onSelect: () => patch.mutate({ id: x.id, body: { status: 'active' } }) }
                            : { label: u.actions.disable, icon: 'pause', onSelect: () => patch.mutate({ id: x.id, body: { status: 'disabled' } }) },
                          ...(x.id !== me?.id
                            ? [
                                {
                                  label: u.actions.delete,
                                  icon: 'trash' as const,
                                  danger: true,
                                  separatorBefore: true,
                                  onSelect: async () => {
                                    if (!(await confirm({ title: u.confirmDelete(x.displayName), message: u.confirmDeleteText, danger: true, confirmLabel: t.common.delete }))) return;
                                    del.mutate(x.id, { onSuccess: () => toast.ok(u.deleted(x.displayName)), onError: (e) => toast.error(t.common.actionFailed, e) });
                                  },
                                },
                              ]
                            : []),
                        ]}
                        trigger={(tp) => (
                          <Button size="sm" variant="ghost" iconOnly icon="more" {...tp}>
                            {t.common.moreActions}
                          </Button>
                        )}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!q.isPending && filtered.length === 0 && <EmptyState art={false} title={t.common.noResults} />}
      </Card>
      <UserDialog open={edit !== undefined} user={edit ?? null} onClose={() => setEdit(undefined)} groups={groups.list} />
    </>
  );
}

function GroupsTab({ createSignal }: { createSignal: number }) {
  const t = useT();
  const g = t.users.groups;
  const toast = useToast();
  const confirm = useConfirm();
  const q = useList<Group>('/groups');
  const users = useList<User>('/users');
  const [edit, setEdit] = useState<Group | null | undefined>(undefined);
  const [form, setForm] = useState({ name: '', description: '' });
  const [members, setMembers] = useState<{ group: Group; ids: string[] } | null>(null);
  const save = useApiMutation(() => (edit ? api.patch(`/groups/${edit.id}`, form) : api.post('/groups', form)), ['/groups']);
  const saveMembers = useApiMutation(() => api.put(`/groups/${members!.group.id}/members`, { userIds: members!.ids }), ['/groups', '/users']);
  const del = useApiMutation((id: string) => api.del(`/groups/${id}`), ['/groups', '/users']);

  useEffect(() => {
    if (createSignal) {
      setForm({ name: '', description: '' });
      setEdit(null);
    }
  }, [createSignal]);

  const items = q.data?.items ?? [];
  return (
    <>
      {!q.isPending && items.length === 0 ? (
        <Card>
          <EmptyState title={g.emptyTitle} text={g.emptyText} />
        </Card>
      ) : (
        <Card>
          <div className={L.tableWrap}>
            <table className={L.table}>
              <thead>
                <tr>
                  <th>{g.cols.name}</th>
                  <th className={L.hideSm}>{g.cols.source}</th>
                  <th className={L.num}>{g.cols.members}</th>
                  <th aria-label={t.common.actions} />
                </tr>
              </thead>
              <tbody>
                {items.map((x) => (
                  <tr key={x.id}>
                    <td>
                      <div className={L.stack}>
                        <span className={L.cellTitle}>{x.name}</span>
                        {x.description && <span className={L.cellSub} style={{ whiteSpace: 'normal' }}>{x.description}</span>}
                      </div>
                    </td>
                    <td className={`${L.hideSm} ${L.secondary}`}>
                      {x.source === 'oidc' ? (
                        <span>
                          <Badge tone="outline">OIDC</Badge> <span className={L.muted}>{x.oidcValue && g.synced(x.oidcValue)}</span>
                        </span>
                      ) : (
                        t.common.sources.local
                      )}
                    </td>
                    <td className={L.num}>{x.memberCount}</td>
                    <td>
                      <div className={L.rowActions}>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="users"
                          onClick={() => setMembers({ group: x, ids: (users.data?.items ?? []).filter((u) => u.groupIds.includes(x.id)).map((u) => u.id) })}
                        >
                          {g.editMembers}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          iconOnly
                          icon="edit"
                          onClick={() => {
                            setForm({ name: x.name, description: x.description ?? '' });
                            setEdit(x);
                          }}
                        >
                          {g.editTitle}
                        </Button>
                        <Menu
                          items={[
                            {
                              label: t.common.delete,
                              icon: 'trash',
                              danger: true,
                              onSelect: async () => {
                                if (!(await confirm({ title: g.confirmDelete(x.name), message: g.confirmDeleteText, danger: true, confirmLabel: t.common.delete }))) return;
                                del.mutate(x.id, { onSuccess: () => toast.ok(t.common.deleted), onError: (e) => toast.error(t.common.actionFailed, e) });
                              },
                            },
                          ]}
                          trigger={(tp) => (
                            <Button size="sm" variant="ghost" iconOnly icon="more" {...tp}>
                              {t.common.moreActions}
                            </Button>
                          )}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      <Dialog
        open={edit !== undefined}
        onClose={() => setEdit(undefined)}
        title={edit ? g.editTitle : g.createTitle}
        width={460}
        onSubmit={() =>
          save.mutate(undefined, {
            onSuccess: () => {
              toast.ok(g.saved);
              setEdit(undefined);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setEdit(undefined)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!form.name}>
              {t.common.save}
            </Button>
          </>
        }
      >
        <Field label={g.name}>{(id) => <Input id={id} required autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Field>
        <Field label={g.description} optional={t.common.optional}>
          {(id) => <Textarea id={id} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />}
        </Field>
      </Dialog>
      <Dialog
        open={!!members}
        onClose={() => setMembers(null)}
        title={members ? g.membersTitle(members.group.name) : ''}
        width={480}
        onSubmit={() =>
          saveMembers.mutate(undefined, {
            onSuccess: () => {
              toast.ok(g.saved);
              setMembers(null);
            },
            onError: (e) => toast.error(t.common.actionFailed, e),
          })
        }
        footer={
          <>
            <Button onClick={() => setMembers(null)}>{t.common.cancel}</Button>
            <Button type="submit" variant="primary" loading={saveMembers.isPending}>
              {t.common.save}
            </Button>
          </>
        }
      >
        {members?.group.source === 'oidc' && <Callout tone="warn">{g.membersSynced}</Callout>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: 340, overflowY: 'auto' }}>
          {(users.data?.items ?? []).map((u) => (
            <Checkbox
              key={u.id}
              label={u.displayName}
              hint={u.email}
              checked={!!members?.ids.includes(u.id)}
              onChange={(e) => members && setMembers({ ...members, ids: e.target.checked ? [...members.ids, u.id] : members.ids.filter((x) => x !== u.id) })}
            />
          ))}
        </div>
      </Dialog>
    </>
  );
}

export function UsersPage() {
  const t = useT();
  const u = t.users;
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'groups' ? 'groups' : 'users';
  const [groupSignal, setGroupSignal] = useState(0);
  const users = useList<User>('/users');
  const groups = useList<Group>('/groups');
  return (
    <Page wide>
      <PageHeader
        title={u.title}
        subtitle={u.subtitle}
        actions={
          tab === 'users' ? (
            <Button variant="primary" icon="plus" onClick={() => setParams({ new: '1' })}>
              {u.add}
            </Button>
          ) : (
            <Button variant="primary" icon="plus" onClick={() => setGroupSignal((x) => x + 1)}>
              {u.groups.add}
            </Button>
          )
        }
      />
      <Tabs
        label={u.title}
        value={tab}
        onChange={(v) => setParams(v === 'users' ? {} : { tab: v }, { replace: true })}
        tabs={[
          { value: 'users', label: u.tabs.users, count: users.data?.total },
          { value: 'groups', label: u.tabs.groups, count: groups.data?.total },
        ]}
      />
      {tab === 'users' ? <UsersTab /> : <GroupsTab createSignal={groupSignal} />}
    </Page>
  );
}
