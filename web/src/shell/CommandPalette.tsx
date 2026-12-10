import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useList } from '../api/queries';
import type { Network, Peer, Policy, User } from '../api/types';
import { useAuth } from '../core/auth';
import { useTheme } from '../core/theme';
import { withViewTransition } from '../core/motion';
import { useT } from '../i18n';
import { Kbd, netColor } from '../ui/bits';
import { Icon, type IconName } from '../ui/Icon';
import s from './shell.module.css';

interface Item {
  id: string;
  group: string;
  title: string;
  sub?: string;
  mono?: boolean;
  icon: IconName | ReactNode;
  keywords: string;
  run: () => void;
}

function score(q: string, hay: string): number {
  if (!q) return 1;
  const h = hay.toLowerCase();
  const i = h.indexOf(q);
  if (i === 0) return 3;
  if (i > 0) return h[i - 1] === ' ' || h[i - 1] === '.' || h[i - 1] === '-' ? 2.5 : 2;
  // subsequence match
  let j = 0;
  for (const ch of h) if (ch === q[j]) j++;
  return j === q.length ? 1 : 0;
}

export function CommandPalette({ open, onClose, onSwitchLocale }: { open: boolean; onClose: () => void; onSwitchLocale: () => void }) {
  const t = useT();
  const p = t.shell.palette;
  const navigate = useNavigate();
  const { logout } = useAuth();
  const { toggle } = useTheme();
  const ref = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);

  const peers = useList<Peer>(open ? '/peers' : null);
  const policies = useList<Policy>(open ? '/policies' : null);
  const users = useList<User>(open ? '/users' : null);
  const networks = useList<Network>(open ? '/networks' : null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setQ('');
      setActive(0);
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open]);

  const go = (to: string) => () => withViewTransition(() => navigate(to));

  const items = useMemo<Item[]>(() => {
    const nav = t.shell.nav;
    const netById = new Map((networks.data?.items ?? []).map((n) => [n.id, n]));
    const actions: Item[] = [
      { id: 'a-key', group: 'actions', title: p.actions.createKey, icon: 'key', keywords: 'enroll key token wek create new', run: go('/keys?new=1') },
      { id: 'a-pol', group: 'actions', title: p.actions.createPolicy, icon: 'access', keywords: 'policy rule acl allow create new', run: go('/access/new') },
      { id: 'a-test', group: 'actions', title: p.actions.testPolicy, icon: 'play', keywords: 'test tester policy reach can access', run: go('/access?tab=tester') },
      { id: 'a-net', group: 'actions', title: p.actions.createNetwork, icon: 'network', keywords: 'network create new', run: go('/networks?new=1') },
      { id: 'a-user', group: 'actions', title: p.actions.inviteUser, icon: 'users', keywords: 'user invite add create new', run: go('/users?new=1') },
      { id: 'a-theme', group: 'actions', title: p.actions.toggleTheme, icon: 'moon', keywords: 'theme dark light mode', run: toggle },
      { id: 'a-lang', group: 'actions', title: p.actions.switchLanguage, icon: 'globe', keywords: 'language sprache deutsch english locale', run: onSwitchLocale },
      { id: 'a-out', group: 'actions', title: p.actions.signOut, icon: 'logout', keywords: 'logout sign out abmelden', run: () => void logout().then(() => navigate('/login')) },
    ];
    const pages: Item[] = (
      [
        ['/', nav.overview, 'overview'],
        ['/networks', nav.networks, 'network'],
        ['/machines', nav.machines, 'machine'],
        ['/devices', nav.devices, 'device'],
        ['/routes', nav.routes, 'route'],
        ['/exits', nav.exits, 'globe'],
        ['/access', nav.access, 'access'],
        ['/users', nav.users, 'users'],
        ['/keys', nav.keys, 'key'],
        ['/gateways', nav.gateways, 'gateway'],
        ['/audit', nav.audit, 'audit'],
        ['/settings', nav.settings, 'settings'],
      ] as [string, string, IconName][]
    ).map(([to, title, icon]) => ({ id: `n-${to}`, group: 'navigate', title, icon, keywords: to, run: go(to) }));
    const peerItems: Item[] = (peers.data?.items ?? []).map((x) => ({
      id: `p-${x.id}`,
      group: 'peers',
      title: x.name,
      sub: `${x.ipv4} · ${netById.get(x.networkId)?.name ?? ''}`,
      mono: true,
      icon: <span style={{ width: 8, height: 8, borderRadius: 2, background: netColor(netById.get(x.networkId)?.color) }} />,
      keywords: [x.name, x.hostname, x.ipv4, x.ipv6, x.dnsName, ...x.tags, x.userDisplayName ?? ''].join(' '),
      run: go(`/peers/${x.id}`),
    }));
    const polItems: Item[] = (policies.data?.items ?? []).map((x) => ({
      id: `po-${x.id}`,
      group: 'policies',
      title: x.name,
      sub: x.description ?? undefined,
      icon: 'access',
      keywords: `${x.name} ${x.description ?? ''}`,
      run: go(`/access/${x.id}`),
    }));
    const userItems: Item[] = (users.data?.items ?? []).map((x) => ({
      id: `u-${x.id}`,
      group: 'users',
      title: x.displayName,
      sub: x.email,
      icon: 'user',
      keywords: `${x.displayName} ${x.email}`,
      run: go(`/users?user=${x.id}`),
    }));
    const netItems: Item[] = (networks.data?.items ?? []).map((x) => ({
      id: `ne-${x.id}`,
      group: 'networks',
      title: x.name,
      sub: x.ipv4Cidr,
      mono: true,
      icon: <span style={{ width: 8, height: 8, borderRadius: 2, background: netColor(x.color) }} />,
      keywords: `${x.name} ${x.slug} ${x.ipv4Cidr} ${x.ipv6Cidr} ${x.dnsZone}`,
      run: go(`/networks/${x.id}`),
    }));
    return [...actions, ...pages, ...peerItems, ...netItems, ...polItems, ...userItems];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peers.data, policies.data, users.data, networks.data, t]);

  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return items.filter((i) => i.group === 'actions' || i.group === 'navigate').slice(0, 12);
    return items
      .map((i) => ({ i, sc: Math.max(score(needle, i.title), score(needle, i.keywords) * 0.9) }))
      .filter((x) => x.sc > 0)
      .sort((a, b) => b.sc - a.sc)
      .slice(0, 30)
      .map((x) => x.i);
  }, [items, q]);

  // keep grouped order stable for display
  const grouped = useMemo(() => {
    const order = ['actions', 'navigate', 'peers', 'networks', 'policies', 'users'];
    const flat: Item[] = [];
    for (const g of order) flat.push(...results.filter((r) => r.group === g));
    return flat;
  }, [results]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const run = (it: Item | undefined) => {
    if (!it) return;
    onClose();
    it.run();
  };

  let lastGroup = '';
  return (
    <dialog
      ref={ref}
      className={s.palette}
      aria-label={p.label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === ref.current && onClose()}
    >
      {open && (
        <div className={s.palPanel}>
          <div className={s.palInput}>
            <Icon name="search" size={18} />
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={p.placeholder}
              aria-label={p.placeholder}
              role="combobox"
              aria-expanded="true"
              aria-controls="palette-list"
              aria-activedescendant={grouped[active] ? `pal-${grouped[active].id}` : undefined}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActive((a) => Math.min(grouped.length - 1, a + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActive((a) => Math.max(0, a - 1));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  run(grouped[active]);
                }
              }}
            />
            <Kbd>Esc</Kbd>
          </div>
          <div className={s.palList} ref={listRef} id="palette-list" role="listbox">
            {grouped.length === 0 && <div className={s.palEmpty}>{p.empty}</div>}
            {grouped.map((it, idx) => {
              const header = it.group !== lastGroup ? <div className={s.palGroup}>{p.groups[it.group]}</div> : null;
              lastGroup = it.group;
              return (
                <div key={it.id}>
                  {header}
                  <button
                    type="button"
                    id={`pal-${it.id}`}
                    role="option"
                    aria-selected={idx === active}
                    className={s.palItem}
                    onMouseMove={() => idx !== active && setActive(idx)}
                    onClick={() => run(it)}
                  >
                    <span className={s.palIcon}>{typeof it.icon === 'string' ? <Icon name={it.icon as IconName} size={16} /> : it.icon}</span>
                    <span className={s.palText}>
                      <span className={s.palTitle}>{it.title}</span>
                      {it.sub && <span className={[s.palSub, it.mono && s.mono].filter(Boolean).join(' ')}>{it.sub}</span>}
                    </span>
                    {idx === active && <Icon name="arrowRight" size={14} style={{ color: 'var(--text-3)' }} />}
                  </button>
                </div>
              );
            })}
          </div>
          <div className={s.palFoot}>
            <span>
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> {p.hint.navigate}
            </span>
            <span>
              <Kbd>↵</Kbd> {p.hint.select}
            </span>
            <span>
              <Kbd>Esc</Kbd> {p.hint.close}
            </span>
          </div>
        </div>
      )}
    </dialog>
  );
}
