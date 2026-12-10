import { useEffect, useMemo, useRef, useState } from 'react';
import { useList } from '../../api/queries';
import type { ExitNode, Route, Selector, SelectorType, Service } from '../../api/types';
import { useAllSegments, useGroupMap, useNetworkMap, usePeerMap, useUserMap } from '../../features/common';
import { useT } from '../../i18n';
import { Button } from '../../ui/Button';
import { Input, Select } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import s from './access.module.css';

export interface Lookup {
  label(sel: Selector): string;
  options(type: SelectorType): { value: string; label: string }[];
  tags: string[];
}

/** Resolves selector ids to readable names and lists candidates for the picker. */
export function useLookup(): Lookup {
  const t = useT();
  const users = useUserMap();
  const groups = useGroupMap();
  const peers = usePeerMap();
  const nets = useNetworkMap();
  const segs = useAllSegments(nets.list);
  const routes = useList<Route>('/routes', { status: 'approved' });
  const exits = useList<ExitNode>('/exit-nodes');
  return useMemo(() => {
    const unknown = t.access.selector.unknown;
    const segName = (id: string) => {
      const sg = segs.find((x) => x.id === id);
      return sg ? `${nets.map.get(sg.networkId)?.slug ?? '?'}/${sg.name}` : unknown;
    };
    const routeList = routes.data?.items ?? [];
    const exitList = exits.data?.items ?? [];
    return {
      tags: [...new Set(peers.list.flatMap((p) => p.tags))].sort(),
      label(sel) {
        switch (sel.type) {
          case 'any':
            return t.access.selector.anyLabel;
          case 'internet': {
            if (!sel.via) return t.access.selector.internetLabel;
            const x = exitList.find((e) => e.id === sel.via);
            return t.access.selector.internetVia(x ? x.peerName : unknown);
          }
          case 'user':
            return users.map.get(sel.id)?.displayName ?? unknown;
          case 'group':
            return groups.map.get(sel.id)?.name ?? unknown;
          case 'peer':
            return peers.map.get(sel.id)?.name ?? unknown;
          case 'network':
            return nets.map.get(sel.id)?.name ?? unknown;
          case 'segment':
            return segName(sel.id);
          case 'route': {
            const r = routeList.find((x) => x.id === sel.id);
            return r ? r.cidr : unknown;
          }
          case 'tag':
          case 'cidr':
            return sel.value;
        }
      },
      options(type) {
        switch (type) {
          case 'user':
            return users.list.map((u) => ({ value: u.id, label: `${u.displayName} · ${u.email}` }));
          case 'group':
            return groups.list.map((g) => ({ value: g.id, label: g.name }));
          case 'peer':
            return peers.list.map((p) => ({ value: p.id, label: `${p.name} · ${p.ipv4}` }));
          case 'network':
            return nets.list.map((n) => ({ value: n.id, label: n.name }));
          case 'segment':
            return segs.map((sg) => ({ value: sg.id, label: `${segName(sg.id)} · ${sg.ipv4Cidr}` }));
          case 'route':
            return routeList.map((r) => ({ value: r.id, label: `${r.cidr} · ${r.peerName}` }));
          case 'internet':
            // Exit nodes a policy may send internet traffic through (the gateway's uplink is the empty choice).
            return exitList
              .filter((e) => e.status !== 'rejected')
              .map((e) => ({ value: e.id, label: e.status === 'approved' ? e.peerName : `${e.peerName} · ${t.exits.status[e.status]}` }));
          default:
            return [];
        }
      },
    };
  }, [t, users.map, users.list, groups.map, groups.list, peers.map, peers.list, nets.map, nets.list, segs, routes.data, exits.data]);
}

const MONO: SelectorType[] = ['cidr', 'route', 'tag'];

export function SelectorChip({ sel, lookup, onRemove }: { sel: Selector; lookup: Lookup; onRemove?: () => void }) {
  const t = useT();
  const label = lookup.label(sel);
  return (
    <span className={s.sel} data-type={sel.type}>
      {sel.type !== 'any' && sel.type !== 'internet' && <span className={s.selType}>{t.access.selector.types[sel.type]}</span>}
      <span className={[s.selValue, MONO.includes(sel.type) && s.mono].filter(Boolean).join(' ')}>{sel.type === 'tag' ? `#${label}` : label}</span>
      {onRemove && (
        <button type="button" className={s.selRemove} onClick={onRemove} aria-label={t.access.selector.remove(label)}>
          <Icon name="x" size={11} strokeWidth={2} />
        </button>
      )}
    </span>
  );
}

export function serviceLabel(svc: Service, anyLabel: string): string {
  if (svc.protocol === 'any') return anyLabel;
  if (svc.protocol === 'icmp') return 'ICMP';
  return `${svc.protocol.toUpperCase()} ${svc.ports}`;
}

export function ServiceChip({ svc, onRemove }: { svc: Service; onRemove?: () => void }) {
  const t = useT();
  const label = serviceLabel(svc, t.access.services.any);
  return (
    <span className={s.svc}>
      {label}
      {onRemove && (
        <button type="button" className={s.selRemove} onClick={onRemove} aria-label={t.access.selector.remove(label)}>
          <Icon name="x" size={11} strokeWidth={2} />
        </button>
      )}
    </span>
  );
}

function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
    };
  }, [open]);
  return { open, setOpen, ref };
}

export function SelectorPicker({ lookup, onAdd, allowed }: { lookup: Lookup; onAdd: (s: Selector) => void; allowed: SelectorType[] }) {
  const t = useT();
  const st = t.access.selector;
  const pop = usePopover();
  const [type, setType] = useState<SelectorType>(allowed.includes('group') ? 'group' : allowed[0]);
  const [value, setValue] = useState('');
  const opts = lookup.options(type);
  const free = type === 'tag' || type === 'cidr';

  const add = () => {
    let sel: Selector | null = null;
    if (type === 'any') sel = { type: 'any' };
    else if (type === 'internet') sel = value ? { type: 'internet', via: value } : { type: 'internet' };
    else if (type === 'tag' && value.trim()) sel = { type: 'tag', value: value.trim().toLowerCase() };
    else if (type === 'cidr' && value.trim()) sel = { type: 'cidr', value: value.trim() };
    else if (value) sel = { type, id: value } as Selector;
    if (!sel) return;
    onAdd(sel);
    setValue('');
    pop.setOpen(false);
  };

  return (
    <div className={s.picker} ref={pop.ref}>
      <Button size="sm" variant="ghost" icon="plus" onClick={() => pop.setOpen(!pop.open)} aria-expanded={pop.open}>
        {st.add}
      </Button>
      {pop.open && (
        <div className={s.pickerPop}>
          <div className={s.typeGrid} role="group">
            {allowed.map((ty) => (
              <button
                key={ty}
                type="button"
                className={s.typeBtn}
                aria-pressed={ty === type}
                onClick={() => {
                  setType(ty);
                  setValue('');
                }}
              >
                {st.types[ty]}
              </button>
            ))}
          </div>
          {type !== 'any' && type !== 'internet' && (
            <div className={s.pickRow}>
              {free ? (
                <>
                  <Input
                    inputSize="sm"
                    mono
                    autoFocus
                    list={type === 'tag' ? 'wrn-tags' : undefined}
                    placeholder={type === 'tag' ? st.tagPlaceholder : st.cidrPlaceholder}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        add();
                      }
                    }}
                    aria-label={st.value}
                  />
                  <datalist id="wrn-tags">
                    {lookup.tags.map((x) => (
                      <option key={x} value={x} />
                    ))}
                  </datalist>
                </>
              ) : (
                <Select inputSize="sm" value={value} onChange={(e) => setValue(e.target.value)} aria-label={st.value}>
                  <option value="">{st.choose}</option>
                  {opts.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              )}
              <Button size="sm" variant="primary" onClick={add} disabled={!value}>
                {st.add}
              </Button>
            </div>
          )}
          {type === 'internet' && (
            <div className={s.pickRow}>
              <Select inputSize="sm" value={value} onChange={(e) => setValue(e.target.value)} aria-label={st.via}>
                <option value="">{st.viaGateway}</option>
                {opts.map((o) => (
                  <option key={o.value} value={o.value}>
                    {st.viaExit(o.label)}
                  </option>
                ))}
              </Select>
              <Button size="sm" variant="primary" onClick={add}>
                {st.add}
              </Button>
            </div>
          )}
          {type === 'any' && (
            <Button size="sm" variant="primary" onClick={add}>
              {st.add}: {st.types[type]}
            </Button>
          )}
          {type === 'internet' && <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>{st.internetHint}</div>}
          {type === 'cidr' && <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>{st.cidrHint}</div>}
        </div>
      )}
    </div>
  );
}

export function ServicePicker({ onAdd }: { onAdd: (svc: Service) => void }) {
  const t = useT();
  const sv = t.access.services;
  const pop = usePopover();
  const [proto, setProto] = useState<'tcp' | 'udp' | 'icmp' | 'any'>('tcp');
  const [ports, setPorts] = useState('');
  const valid = proto === 'icmp' || proto === 'any' || /^\d{1,5}(-\d{1,5})?(,\d{1,5}(-\d{1,5})?)*$/.test(ports.replace(/\s/g, ''));
  const add = () => {
    if (!valid) return;
    onAdd(proto === 'tcp' || proto === 'udp' ? { protocol: proto, ports: ports.replace(/\s/g, '') } : { protocol: proto });
    setPorts('');
    pop.setOpen(false);
  };
  return (
    <div className={s.picker} ref={pop.ref}>
      <Button size="sm" variant="ghost" icon="plus" onClick={() => pop.setOpen(!pop.open)} aria-expanded={pop.open}>
        {t.access.selector.add}
      </Button>
      {pop.open && (
        <div className={s.pickerPop} style={{ width: 280 }}>
          <div className={s.typeGrid} style={{ gridTemplateColumns: 'repeat(4, 1fr)' }}>
            {(['tcp', 'udp', 'icmp', 'any'] as const).map((p) => (
              <button key={p} type="button" className={s.typeBtn} aria-pressed={p === proto} onClick={() => setProto(p)}>
                {p === 'any' ? sv.protocolAny : p.toUpperCase()}
              </button>
            ))}
          </div>
          {(proto === 'tcp' || proto === 'udp') && (
            <Input
              inputSize="sm"
              mono
              autoFocus
              placeholder={sv.portsPlaceholder}
              value={ports}
              aria-label={sv.ports}
              aria-invalid={!!ports && !valid}
              onChange={(e) => setPorts(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  add();
                }
              }}
            />
          )}
          <Button size="sm" variant="primary" onClick={add} disabled={!valid || ((proto === 'tcp' || proto === 'udp') && !ports)}>
            {t.access.selector.add}
          </Button>
        </div>
      )}
    </div>
  );
}
