import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { useT } from '../i18n';
import { Button } from './Button';
import { Input } from './Field';
import s from './overlay.module.css';

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** Wraps body + footer in a <form>; Enter submits. */
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
}

/** Native <dialog> (focus trap, Esc, inert background) with a calm pop-in. */
export function Dialog({ open, onClose, title, description, children, footer, width, onSubmit }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  const inner = (
    <>
      <div className={s.body}>{children}</div>
      {footer && <div className={s.foot}>{footer}</div>}
    </>
  );
  return (
    <dialog
      ref={ref}
      className={s.dialog}
      style={{ '--w': width ? `${width}px` : undefined } as CSSProperties}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      {open && (
        <div className={s.panel}>
          <div className={s.head}>
            <div className={s.title}>
              {title}
              {description && <div className={s.desc}>{description}</div>}
            </div>
          </div>
          {onSubmit ? (
            <form
              style={{ display: 'contents' }}
              onSubmit={(e) => {
                e.preventDefault();
                onSubmit(e);
              }}
            >
              {inner}
            </form>
          ) : (
            inner
          )}
        </div>
      )}
    </dialog>
  );
}

// ---------- confirm ----------
interface ConfirmOptions {
  title: ReactNode;
  message?: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  /** Require typing this text to enable the confirm button. */
  typeToConfirm?: string;
}
type ConfirmFn = (o: ConfirmOptions) => Promise<boolean>;
const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const [state, setState] = useState<(ConfirmOptions & { resolve: (v: boolean) => void }) | null>(null);
  const [typed, setTyped] = useState('');
  const confirm = useCallback<ConfirmFn>(
    (o) =>
      new Promise<boolean>((resolve) => {
        setTyped('');
        setState({ ...o, resolve });
      }),
    [],
  );
  const close = (v: boolean) => {
    state?.resolve(v);
    setState(null);
  };
  const blocked = !!state?.typeToConfirm && typed !== state.typeToConfirm;
  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <Dialog
        open={!!state}
        onClose={() => close(false)}
        title={state?.title}
        description={state?.message}
        width={440}
        onSubmit={() => !blocked && close(true)}
        footer={
          <>
            <Button onClick={() => close(false)}>{t.common.cancel}</Button>
            <Button type="submit" variant={state?.danger ? 'danger' : 'primary'} disabled={blocked} autoFocus={!state?.typeToConfirm}>
              {state?.confirmLabel ?? t.common.confirm}
            </Button>
          </>
        }
      >
        {state?.typeToConfirm && (
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 'var(--fs-sm)', color: 'var(--text-2)' }}>
            {t.common.typeToConfirm(state.typeToConfirm)}
            <Input mono autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
          </label>
        )}
      </Dialog>
    </ConfirmContext.Provider>
  );
}

export function useConfirm(): ConfirmFn {
  const c = useContext(ConfirmContext);
  if (!c) throw new Error('useConfirm outside ConfirmProvider');
  return c;
}
