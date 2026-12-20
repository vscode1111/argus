import claudeIcon from '../../assets/claude.png?inline';
import styles from './ProviderIcon.module.css';

interface Props {
  providerId: string;
  label?: boolean;
  active?: boolean;
  size?: number;
  className?: string;
  title?: string;
}

export function ProviderIcon({ providerId, label = false, active = false, size = 16, className, title }: Props) {
  if (providerId === 'codex') {
    return <span
      className={[styles.icon, styles.openai, className].filter(Boolean).join(' ')}
      data-provider-icon={providerId}
      style={{ width: size, height: size }}
      role={label ? 'img' : undefined}
      aria-label={label ? active ? 'Codex, working now' : 'Codex' : undefined}
      aria-hidden={label ? undefined : true}
      title={title ?? (active ? 'Working now' : undefined)}
    />;
  }
  if (providerId === 'claude') {
    return <img
      className={[styles.icon, className].filter(Boolean).join(' ')}
      data-provider-icon={providerId}
      style={{ width: size, height: size }}
      src={claudeIcon}
      alt={label ? active ? 'Claude, working now' : 'Claude' : ''}
      aria-hidden={label ? undefined : true}
      title={title ?? (active ? 'Working now' : undefined)}
    />;
  }
  if (providerId === 'antigravity') {
    return <svg
      className={[styles.icon, className].filter(Boolean).join(' ')}
      data-provider-icon={providerId}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? 'img' : undefined}
      aria-label={label ? active ? 'Antigravity, working now' : 'Antigravity' : undefined}
      aria-hidden={label ? undefined : true}
      title={title ?? (active ? 'Working now' : undefined)}
    >
      <path d="M12 3l7 16-7-4-7 4 7-16z" />
    </svg>;
  }
  return null;
}
