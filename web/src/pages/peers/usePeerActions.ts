import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { invalidate } from '../../api/queries';
import type { Peer } from '../../api/types';
import { useT } from '../../i18n';
import { useConfirm } from '../../ui/Dialog';
import type { MenuItem } from '../../ui/Menu';
import { useToast } from '../../ui/Toast';

export const removeIcon = (peer: Peer) => (peer.kind === 'machine' || peer.provisioning === 'config' ? ('trash' as const) : ('logout' as const));

export function usePeerActions() {
  const t = useT();
  const p = t.peers;
  const qc = useQueryClient();
  const confirm = useConfirm();
  const toast = useToast();
  const refresh = () => invalidate(qc, '/peers', '/overview', '/networks');

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.ok(ok);
    } catch (e) {
      toast.error(t.common.actionFailed, e);
    } finally {
      void refresh();
    }
  };

  const disable = async (peer: Peer) => {
    if (!(await confirm({ title: p.confirmDisable(peer.name), message: p.confirmDisableText, confirmLabel: p.actions.disable, danger: true }))) return;
    await run(() => api.post(`/peers/${peer.id}/disable`), p.disabledToast(peer.name));
  };
  const enable = (peer: Peer) => run(() => api.post(`/peers/${peer.id}/enable`), p.enabledToast(peer.name));
  const removeLabel = (peer: Peer) => (peer.provisioning === 'config' ? p.wireguard.remove : peer.kind === 'machine' ? p.actions.remove : p.actions.endSession);
  const remove = async (peer: Peer): Promise<boolean> => {
    const machine = peer.kind === 'machine';
    const config = peer.provisioning === 'config';
    const ok = await confirm({
      title: config ? p.wireguard.confirmRemove(peer.name) : machine ? p.confirmRemove(peer.name) : p.confirmEnd(peer.name),
      message: config ? p.wireguard.confirmRemoveText : machine ? p.confirmRemoveText : p.confirmEndText,
      confirmLabel: removeLabel(peer),
      danger: true,
      typeToConfirm: machine ? peer.name : undefined,
    });
    if (!ok) return false;
    await run(() => api.del(`/peers/${peer.id}`), p.removedToast(peer.name));
    return true;
  };

  const menu = (peer: Peer, open?: () => void): MenuItem[] => [
    ...(open ? [{ label: p.actions.open, icon: 'arrowRight' as const, onSelect: open }] : []),
    peer.status === 'disabled'
      ? { label: p.actions.enable, icon: 'power' as const, onSelect: () => void enable(peer) }
      : { label: p.actions.disable, icon: 'pause' as const, onSelect: () => void disable(peer) },
    {
      label: removeLabel(peer),
      icon: removeIcon(peer),
      danger: true,
      separatorBefore: true,
      onSelect: () => void remove(peer),
    },
  ];

  return { disable, enable, remove, menu, removeLabel };
}
