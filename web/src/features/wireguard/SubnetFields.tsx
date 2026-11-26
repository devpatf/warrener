import { useEffect, useState } from 'react';
import { api } from '../../api/client';
import { useApiMutation } from '../../api/queries';
import type { Peer, Route } from '../../api/types';
import { useT } from '../../i18n';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Field, Segmented, Textarea } from '../../ui/Field';
import { Callout, L } from '../../ui/layout';
import { useToast } from '../../ui/Toast';

export type RouteMode = 'masquerade' | 'routed';

/** "192.168.1.0/24, 10.0.0.0/8" or one per line → list. */
export const parseSubnets = (s: string) => [...new Set(s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];

/** Subnets behind a host with a config file, plus the NAT mode for all of them. */
export function SubnetFields({ subnets, mode, onChange }: { subnets: string; mode: RouteMode; onChange: (subnets: string, mode: RouteMode) => void }) {
  const t = useT();
  const w = t.peers.wireguard;
  return (
    <>
      <Field label={w.subnets} hint={w.subnetsHint} optional={t.common.optional} className={L.full}>
        {(id, desc) => <Textarea id={id} mono rows={2} aria-describedby={desc} placeholder="192.168.88.0/24" value={subnets} onChange={(e) => onChange(e.target.value, mode)} />}
      </Field>
      {parseSubnets(subnets).length > 0 && (
        <Field label={w.subnetMode} hint={t.routes.modeHint[mode]} className={L.full}>
          {() => (
            <Segmented
              label={w.subnetMode}
              value={mode}
              onChange={(m) => onChange(subnets, m)}
              options={[
                { value: 'masquerade', label: t.routes.modes.masquerade },
                { value: 'routed', label: t.routes.modes.routed },
              ]}
            />
          )}
        </Field>
      )}
    </>
  );
}

/** Edit the subnets of a config host (PUT /peers/:id/routes). */
export function ConfigRoutesDialog({ open, onClose, peer, routes }: { open: boolean; onClose: () => void; peer: Peer; routes: Route[] }) {
  const t = useT();
  const w = t.peers.wireguard;
  const toast = useToast();
  const [subnets, setSubnets] = useState('');
  const [mode, setMode] = useState<RouteMode>('masquerade');
  useEffect(() => {
    if (!open) return;
    setSubnets(routes.map((r) => r.cidr).join('\n'));
    setMode(routes[0]?.mode ?? 'masquerade');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const save = useApiMutation(
    () => api.put<{ routes: Route[] }>(`/peers/${peer.id}/routes`, { advertise: parseSubnets(subnets).map((cidr) => ({ cidr, mode })) }),
    ['/routes', '/peers', '/overview'],
  );
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={w.editSubnetsTitle(peer.name)}
      width={520}
      onSubmit={() =>
        save.mutate(undefined, {
          onSuccess: () => {
            toast.ok(t.common.saved);
            onClose();
          },
          onError: (e) => toast.error(t.common.actionFailed, e),
        })
      }
      footer={
        <>
          <Button onClick={onClose}>{t.common.cancel}</Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {t.common.save}
          </Button>
        </>
      }
    >
      <div className={L.formGrid}>
        <SubnetFields
          subnets={subnets}
          mode={mode}
          onChange={(s, m) => {
            setSubnets(s);
            setMode(m);
          }}
        />
      </div>
      <Callout icon="info">{w.forwardingNote}</Callout>
    </Dialog>
  );
}
