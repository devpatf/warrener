import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../api/client';
import { useT } from '../i18n';
import { Icon } from './Icon';
import s from './overlay.module.css';

type ToastTone = 'ok' | 'error' | 'info';
interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  message?: string;
  leaving?: boolean;
}
interface ToastApi {
  ok: (title: string, message?: string) => void;
  info: (title: string, message?: string) => void;
  error: (title: string, err?: unknown) => void;
}
const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const t = useT();
  const [items, setItems] = useState<ToastItem[]>([]);
  const next = useRef(1);

  const dismiss = useCallback((id: number) => {
    setItems((xs) => xs.map((x) => (x.id === id ? { ...x, leaving: true } : x)));
    window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 220);
  }, []);

  const push = useCallback(
    (tone: ToastTone, title: string, message?: string) => {
      const id = next.current++;
      setItems((xs) => [...xs.slice(-3), { id, tone, title, message }]);
      window.setTimeout(() => dismiss(id), tone === 'error' ? 7000 : 4000);
    },
    [dismiss],
  );

  const api = useMemo<ToastApi>(
    () => ({
      ok: (title, message) => push('ok', title, message),
      info: (title, message) => push('info', title, message),
      error: (title, err) => push('error', title, err === undefined ? undefined : errorMessage(err)),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className={s.toasts} role="region" aria-live="polite" aria-label={t.common.notifications}>
        {items.map((x) => (
          <div key={x.id} className={s.toast} data-tone={x.tone} data-leaving={x.leaving} role={x.tone === 'error' ? 'alert' : 'status'}>
            <Icon name={x.tone === 'ok' ? 'check' : x.tone === 'error' ? 'alert' : 'info'} size={16} className={s.toastIcon} />
            <div className={s.toastBody}>
              <div className={s.toastTitle}>{x.title}</div>
              {x.message && <div className={s.toastMsg}>{x.message}</div>}
            </div>
            <button type="button" className={s.toastClose} onClick={() => dismiss(x.id)} aria-label={t.common.close}>
              <Icon name="x" size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const c = useContext(ToastContext);
  if (!c) throw new Error('useToast outside ToastProvider');
  return c;
}
