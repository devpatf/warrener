import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Icon, type IconName } from './Icon';
import s from './controls.module.css';

interface FieldProps {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  optional?: string;
  children: (id: string, describedBy?: string) => ReactNode;
  className?: string;
}

/** Label + control + hint/error, wired up with ids for a11y. */
export function Field({ label, hint, error, optional, children, className }: FieldProps) {
  const id = useId();
  const descId = hint || error ? `${id}-desc` : undefined;
  return (
    <div className={[s.field, className].filter(Boolean).join(' ')}>
      {label && (
        <label className={s.label} htmlFor={id}>
          <span>{label}</span>
          {optional && <span className={s.optional}>{optional}</span>}
        </label>
      )}
      {children(id, descId)}
      {error ? (
        <div id={descId} className={s.error} role="alert">
          {error}
        </div>
      ) : hint ? (
        <div id={descId} className={s.hint}>
          {hint}
        </div>
      ) : null}
    </div>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { mono?: boolean; icon?: IconName; inputSize?: 'sm' | 'md' }>(
  function Input({ mono, icon, className, inputSize, ...rest }, ref) {
    const input = <input ref={ref} className={[s.input, mono && s.mono, inputSize === 'sm' && s.sm, className].filter(Boolean).join(' ')} {...rest} />;
    if (!icon) return input;
    return (
      <div className={s.inputGroup}>
        <Icon name={icon} size={15} />
        {input}
      </div>
    );
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }>(function Textarea(
  { mono, className, ...rest },
  ref,
) {
  return <textarea ref={ref} className={[s.input, mono && s.mono, className].filter(Boolean).join(' ')} {...rest} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement> & { inputSize?: 'sm' | 'md' }>(function Select(
  { className, children, inputSize, ...rest },
  ref,
) {
  return (
    <div className={[s.selectWrap, inputSize === 'sm' && s.sm, className].filter(Boolean).join(' ')}>
      <select ref={ref} className={[s.input, s.select].join(' ')} {...rest}>
        {children}
      </select>
      <Icon name="chevronDown" size={14} />
    </div>
  );
});

export function Checkbox({ label, hint, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: ReactNode; hint?: ReactNode }) {
  return (
    <label className={s.check}>
      <input type="checkbox" {...rest} />
      <span className={s.checkText}>
        <span>{label}</span>
        {hint && <span className={s.checkHint}>{hint}</span>}
      </span>
    </label>
  );
}

export function Switch({ label, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return <input type="checkbox" role="switch" aria-label={label} title={label} className={s.switch} {...rest} />;
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; count?: number }[];
  label: string;
}) {
  return (
    <div className={s.segmented} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" className={s.segment} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
          {o.count != null && <span className={s.segCount}>{o.count}</span>}
        </button>
      ))}
    </div>
  );
}
