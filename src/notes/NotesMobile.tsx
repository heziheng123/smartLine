import { useEffect, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';

const NOTES_MOBILE_QUERY = '(max-width: 760px)';

export function useNarrowNotes(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(NOTES_MOBILE_QUERY).matches);

  useEffect(() => {
    const media = window.matchMedia(NOTES_MOBILE_QUERY);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  return narrow;
}

export function NotesSheet({ title, subtitle, onClose, children }: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return <div className="notes-m-sheet-root">
    <div className="notes-m-sheet-dim" role="presentation" aria-hidden="true" onClick={onClose} />
    <div className="notes-m-sheet" role="dialog" aria-modal="true" aria-label={title}>
      <div className="notes-m-sheet-handle" aria-hidden="true" />
      <header className="notes-m-sheet-head">
        <h2>{title}</h2>
        {subtitle && <p>{subtitle}</p>}
        <button type="button" className="notes-m-sheet-close" aria-label="关闭面板" onClick={onClose}><X size={17} /></button>
      </header>
      <div className="notes-m-sheet-body">{children}</div>
    </div>
  </div>;
}

export function SheetRow({ icon, label, hint, danger, disabled, pressed, onClick }: {
  icon: ReactNode;
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  pressed?: boolean;
  onClick: () => void;
}) {
  return <button type="button" className={`notes-m-srow${danger ? ' is-danger' : ''}`} disabled={disabled} aria-pressed={pressed} onClick={onClick}>
    <span className="notes-m-srow-icon" aria-hidden="true">{icon}</span>
    <span className="notes-m-srow-label">{label}</span>
    {hint && <small>{hint}</small>}
  </button>;
}
