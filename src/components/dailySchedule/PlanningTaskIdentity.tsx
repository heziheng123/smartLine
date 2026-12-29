import type { ReactNode } from 'react';
import { CircleDashed, Link } from 'lucide-react';

interface Props {
  title: string;
  titleClass?: string;
  linkState?: 'linked' | 'unlinked';
  metadata?: ReactNode;
  onOpen?: () => void;
}

export default function PlanningTaskIdentity({ title, titleClass = '', linkState, metadata, onOpen }: Props) {
  return <div className="ds-task-identity">
    <div className="ds-task-title-line">
      {onOpen
        ? <button type="button" className={`ds-task-title ${titleClass}`} title={title} onClick={(event) => { event.stopPropagation(); onOpen(); }}>{title}</button>
        : <span className={`ds-task-title ${titleClass}`} title={title}>{title}</span>}
      {linkState === 'linked' && <span className="ds-task-link" title="已绑定节点"><Link size={11} /></span>}
      {linkState === 'unlinked' && <span className="ds-task-link" title="未绑定节点"><CircleDashed size={11} /></span>}
    </div>
    {metadata && <div className="ds-task-meta">{metadata}</div>}
  </div>;
}
