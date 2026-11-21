import { LogoMark } from '../../ui/Logo';
import s from './auth.module.css';

export function Splash() {
  return (
    <div className={s.splash} role="status" aria-label="Loading">
      <LogoMark size={36} />
    </div>
  );
}
