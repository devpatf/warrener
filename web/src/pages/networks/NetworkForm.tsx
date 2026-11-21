import { useState, type CSSProperties } from 'react';
import { NETWORK_COLORS, type Network, type NetworkColor } from '../../api/types';
import { useGroupMap } from '../../features/common';
import { useT } from '../../i18n';
import { netColor } from '../../ui/bits';
import { Checkbox, Field, Input, Textarea } from '../../ui/Field';
import { L } from '../../ui/layout';
import s from './networks.module.css';

export interface NetworkDraft {
  name: string;
  slug: string;
  description: string;
  color: NetworkColor;
  ipv4Cidr: string;
  ipv6Cidr: string;
  dnsZone: string;
  mtu: number;
  ttlHours: number;
  deviceGroupIds: string[];
}

export function draftFrom(n?: Network): NetworkDraft {
  return {
    name: n?.name ?? '',
    slug: n?.slug ?? '',
    description: n?.description ?? '',
    color: n?.color ?? 'teal',
    ipv4Cidr: n?.ipv4Cidr ?? '',
    ipv6Cidr: n?.ipv6Cidr ?? '',
    dnsZone: n?.dnsZone ?? '',
    mtu: n?.mtu ?? 1380,
    ttlHours: n ? Math.round(n.deviceSessionTtlSeconds / 3600) : 12,
    deviceGroupIds: n?.deviceGroupIds ?? [],
  };
}

export function draftToBody(d: NetworkDraft, isNew: boolean) {
  const body: Record<string, unknown> = {
    name: d.name.trim(),
    description: d.description.trim() || undefined,
    color: d.color,
    mtu: Number(d.mtu),
    deviceSessionTtlSeconds: Math.round(Number(d.ttlHours) * 3600),
    deviceGroupIds: d.deviceGroupIds,
    dnsZone: d.dnsZone.trim() || undefined,
  };
  if (isNew) {
    body.slug = d.slug;
    if (d.ipv4Cidr.trim()) body.ipv4Cidr = d.ipv4Cidr.trim();
    if (d.ipv6Cidr.trim()) body.ipv6Cidr = d.ipv6Cidr.trim();
  }
  return body;
}

export const slugify = (v: string) =>
  v
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);

export function ColorPicker({ value, onChange }: { value: NetworkColor; onChange: (c: NetworkColor) => void }) {
  return (
    <div className={s.colors} role="radiogroup">
      {NETWORK_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="radio"
          aria-checked={c === value}
          aria-label={c}
          title={c}
          className={s.colorBtn}
          style={{ '--c': netColor(c) } as CSSProperties}
          onClick={() => onChange(c)}
        />
      ))}
    </div>
  );
}

export function NetworkForm({ draft, onChange, isNew }: { draft: NetworkDraft; onChange: (d: NetworkDraft) => void; isNew: boolean }) {
  const t = useT();
  const f = t.networks.form;
  const groups = useGroupMap();
  const [slugTouched, setSlugTouched] = useState(!isNew);
  const set = <K extends keyof NetworkDraft>(k: K, v: NetworkDraft[K]) => onChange({ ...draft, [k]: v });
  const slugValid = /^[a-z0-9][a-z0-9-]{0,62}$/.test(draft.slug) || !draft.slug;
  return (
    <div className={L.formGrid}>
      <Field label={f.name}>
        {(id) => (
          <Input
            id={id}
            required
            autoFocus={isNew}
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value, slug: slugTouched ? draft.slug : slugify(e.target.value) })}
          />
        )}
      </Field>
      <Field label={f.slug} hint={f.slugHint} error={slugValid ? undefined : f.slugHint}>
        {(id, d) => (
          <Input
            id={id}
            mono
            required
            disabled={!isNew}
            aria-describedby={d}
            aria-invalid={!slugValid}
            value={draft.slug}
            onChange={(e) => {
              setSlugTouched(true);
              set('slug', e.target.value.toLowerCase());
            }}
          />
        )}
      </Field>
      <Field label={f.description} optional={t.common.optional} className={L.full}>
        {(id) => <Textarea id={id} rows={2} value={draft.description} onChange={(e) => set('description', e.target.value)} />}
      </Field>
      <Field label={f.color} hint={f.colorHint} className={L.full}>
        {() => <ColorPicker value={draft.color} onChange={(c) => set('color', c)} />}
      </Field>
      <Field label={f.ipv4} optional={isNew ? f.auto : undefined}>
        {(id) => <Input id={id} mono placeholder="100.67.0.0/16" disabled={!isNew} value={draft.ipv4Cidr} onChange={(e) => set('ipv4Cidr', e.target.value)} />}
      </Field>
      <Field label={f.ipv6} optional={isNew ? f.auto : undefined}>
        {(id) => <Input id={id} mono placeholder="fd3a:…::/56" disabled={!isNew} value={draft.ipv6Cidr} onChange={(e) => set('ipv6Cidr', e.target.value)} />}
      </Field>
      <Field label={f.dnsZone} optional={isNew ? f.auto : undefined}>
        {(id) => (
          <Input id={id} mono placeholder={`${draft.slug || 'name'}.warrener.internal`} value={draft.dnsZone} onChange={(e) => set('dnsZone', e.target.value)} />
        )}
      </Field>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
        <Field label={f.mtu}>{(id) => <Input id={id} type="number" min={1280} max={1500} value={draft.mtu} onChange={(e) => set('mtu', Number(e.target.value))} />}</Field>
        <Field label={`${f.ttl} (${f.hours})`}>
          {(id) => <Input id={id} type="number" min={1} max={720} value={draft.ttlHours} onChange={(e) => set('ttlHours', Number(e.target.value))} />}
        </Field>
      </div>
      <Field label={f.deviceGroups} hint={f.deviceGroupsHint} className={L.full}>
        {() =>
          groups.list.length === 0 ? (
            <div className={L.muted}>{f.noGroups}</div>
          ) : (
            <div className={s.groupList}>
              {groups.list.map((g) => (
                <Checkbox
                  key={g.id}
                  label={g.name}
                  hint={g.description ?? undefined}
                  checked={draft.deviceGroupIds.includes(g.id)}
                  onChange={(e) =>
                    set('deviceGroupIds', e.target.checked ? [...draft.deviceGroupIds, g.id] : draft.deviceGroupIds.filter((x) => x !== g.id))
                  }
                />
              ))}
            </div>
          )
        }
      </Field>
    </div>
  );
}
