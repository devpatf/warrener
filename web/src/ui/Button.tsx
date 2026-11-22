import { forwardRef, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';
import s from './controls.module.css';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dangerGhost';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md';
  icon?: IconName;
  iconRight?: IconName;
  loading?: boolean;
  /** Renders a square icon-only button; `children` becomes the accessible label. */
  iconOnly?: boolean;
  children?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, iconRight, loading, iconOnly, className, children, type = 'button', disabled, ...rest },
  ref,
) {
  const cls = [s.btn, variant !== 'secondary' && s[variant], size === 'sm' && s.sm, iconOnly && s.iconOnly, loading && s.loading, className]
    .filter(Boolean)
    .join(' ');
  const iconSize = size === 'sm' ? 14 : 16;
  return (
    <button
      ref={ref}
      type={type}
      className={cls}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-label={iconOnly && typeof children === 'string' ? children : rest['aria-label']}
      title={iconOnly && typeof children === 'string' ? children : rest.title}
      {...rest}
    >
      {icon && <Icon name={icon} size={iconSize} />}
      {!iconOnly && children != null && <span>{children}</span>}
      {iconRight && <Icon name={iconRight} size={iconSize} />}
      {loading && <span className={s.spinner} aria-hidden />}
    </button>
  );
});

export interface ButtonLinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md';
  icon?: IconName;
  children?: ReactNode;
}

/** A link styled like a Button (downloads, external pages). */
export function ButtonLink({ variant = 'secondary', size = 'md', icon, className, children, ...rest }: ButtonLinkProps) {
  const cls = [s.btn, variant !== 'secondary' && s[variant], size === 'sm' && s.sm, className].filter(Boolean).join(' ');
  return (
    <a className={cls} {...rest}>
      {icon && <Icon name={icon} size={size === 'sm' ? 14 : 16} />}
      {children != null && <span>{children}</span>}
    </a>
  );
}
