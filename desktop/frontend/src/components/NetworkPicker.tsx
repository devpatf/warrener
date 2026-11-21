import { useEffect, useRef, useState } from 'react';
import { errorMessage, type Network } from '../bridge';
import { t } from '../lib/i18n';
import { Check, Chevron } from './icons';

const colorVar = (c?: string | null) => `var(--net-${c || 'teal'}, var(--net-teal))`;

interface Props {
  items: Network[] | null;
  /** Called when the list opens, to refresh it. */
  onOpen(): Promise<unknown>;
  currentId?: string | null;
  currentName?: string | null;
  disabled?: boolean;
  onSelect(id: string): void;
}

/** Pill showing the network (with its identity colour) and a small listbox to switch. */
export function NetworkPicker({ items, onOpen, currentId, currentName, disabled, onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setErr(null);
    onOpen().catch((e) => setErr(errorMessage(e)));
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const current = items?.find((n) => n.id === currentId);
  const name = currentName || current?.name || t('network.default');

  return (
    <div className="picker" ref={ref}>
      <button type="button" className="picker-btn" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => setOpen((o) => !o)} title={t('network.choose')}>
        <span className="net-dot" style={{ background: colorVar(current?.color) }} />
        <span className="picker-name">{name}</span>
        <Chevron size={14} />
      </button>
      {open && (
        <div className="popover" role="listbox" aria-label={t('network.choose')}>
          {err && <p className="popover-note">{err}</p>}
          {!err && !items?.length && <p className="popover-note">…</p>}
          {items?.map((n) => (
            <button
              key={n.id}
              type="button"
              role="option"
              aria-selected={n.id === currentId}
              className="popover-item"
              onClick={() => {
                setOpen(false);
                if (n.id !== currentId) onSelect(n.id);
              }}
            >
              <span className="net-dot" style={{ background: colorVar(n.color) }} />
              <span>{n.name}</span>
              {n.id === currentId && <Check size={14} className="popover-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
