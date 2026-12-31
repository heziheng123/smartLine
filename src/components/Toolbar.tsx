import React, { type ReactNode } from 'react';
import { BrainCircuit, CalendarClock, CalendarDays, LayoutGrid, Map, Network, NotebookPen, PanelLeftClose, PanelLeftOpen, Settings2 } from 'lucide-react';
import '@/styles/workspace-navigation.css';

export type AppModule = 'timeline' | 'ebb' | 'daily-schedule' | 'week-matrix' | 'knowledge-graph' | 'whiteboard' | 'notes';

interface ToolbarProps {
  currentView: AppModule;
  onViewChange: (view: AppModule) => void;
  onViewPreload?: (view: AppModule) => void;
  desktop: boolean;
  onOpenAppearance: () => void;
}

const NAV_EXPANDED_KEY = 'smartline-workspace-navigation-expanded';
const NAV_ITEMS: { module: AppModule; label: string; phoneLabel: string; icon: ReactNode }[] = [
  { module: 'daily-schedule', label: '日程', phoneLabel: '日程', icon: <CalendarClock size={18} /> },
  { module: 'whiteboard', label: '白板', phoneLabel: '白板', icon: <Map size={18} /> },
  { module: 'notes', label: '笔记', phoneLabel: '笔记', icon: <NotebookPen size={18} /> },
  { module: 'timeline', label: '项目规划', phoneLabel: '项目', icon: <CalendarDays size={18} /> },
  { module: 'week-matrix', label: '周矩阵', phoneLabel: '本周', icon: <LayoutGrid size={18} /> },
  { module: 'ebb', label: '艾宾浩斯复习', phoneLabel: '复习', icon: <BrainCircuit size={18} /> },
  { module: 'knowledge-graph', label: '知识大盘', phoneLabel: '知识', icon: <Network size={18} /> },
];

const Toolbar: React.FC<ToolbarProps> = ({ currentView, onViewChange, onViewPreload, desktop, onOpenAppearance }) => {
  const [expanded, setExpanded] = React.useState(() => {
    try { return localStorage.getItem(NAV_EXPANDED_KEY) === 'true'; } catch { return false; }
  });
  const dockRef = React.useRef<HTMLDivElement>(null);
  const pillRef = React.useRef<HTMLSpanElement>(null);
  React.useLayoutEffect(() => {
    if (desktop) return;
    const dock = dockRef.current;
    const pill = pillRef.current;
    if (!dock || !pill) return;
    const activeBtn = dock.querySelector<HTMLElement>('.tl-dock-btn--active');
    if (!activeBtn) return;
    const alignIndicator = () => {
      const dockRect = dock.getBoundingClientRect();
      if (!dockRect.width) return;
      const buttonRect = activeBtn.getBoundingClientRect();
      const center = buttonRect.left - dockRect.left + buttonRect.width / 2;
      pill.style.transform = `translateX(${center}px) translateX(-50%)`;
      pill.style.opacity = '1';
    };
    alignIndicator();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', alignIndicator);
      return () => window.removeEventListener('resize', alignIndicator);
    }
    const observer = new ResizeObserver(alignIndicator);
    observer.observe(dock);
    observer.observe(activeBtn);
    return () => observer.disconnect();
  }, [currentView, desktop]);
  const toggleNavigation = () => {
    const next = !expanded;
    setExpanded(next);
    try { localStorage.setItem(NAV_EXPANDED_KEY, String(next)); } catch { /* optional preference */ }
  };
  return <nav className={`tl-dock-wrapper${desktop ? ' tl-dock-wrapper--rail' : ''}`} data-expanded={desktop && expanded || undefined} aria-label="应用导航">
    {desktop && <div className="workspace-nav-identity" aria-label="SmartLine">
      <svg className="workspace-nav-mark" aria-hidden="true" viewBox="0 0 28 28" fill="none">
        <path d="M20 8.5h-8a3.5 3.5 0 0 0 0 7h4a2 2 0 0 1 0 4H8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        <circle cx="20" cy="8.5" r="1.45" fill="currentColor" /><circle cx="8" cy="19.5" r="1.45" fill="currentColor" />
      </svg>
      <span>SmartLine</span>
    </div>}
    <div
      ref={dockRef}
      className="tl-dock"
      role="tablist"
      aria-label="主导航"
      aria-orientation={desktop ? 'vertical' : 'horizontal'}
      id="workspace-nav-tabs"
      onKeyDown={(event) => {
        const forward = event.key === (desktop ? 'ArrowDown' : 'ArrowRight');
        const backward = event.key === (desktop ? 'ArrowUp' : 'ArrowLeft');
        if (!forward && !backward && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        const index = tabs.indexOf(event.target as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
          : (index + (forward ? 1 : tabs.length - 1)) % tabs.length;
        tabs[next]?.focus();
      }}
    >
      {!desktop && <span ref={pillRef} className="tl-dock-sliding-pill" aria-hidden="true" />}
      {NAV_ITEMS.map((item) => {
        const active = currentView === item.module;
        return (
          <button
            key={item.module}
            role="tab"
            aria-selected={active}
            aria-controls={`view-${item.module}`}
            aria-label={item.label}
            type="button"
            className={`tl-dock-btn ${active ? 'tl-dock-btn--active' : ''}`}
            onClick={() => onViewChange(item.module)}
            onPointerEnter={() => onViewPreload?.(item.module)}
            onFocus={() => onViewPreload?.(item.module)}
            title={item.label}
          >
            {item.icon}
            <span className={desktop ? 'workspace-nav-label' : 'tl-dock-phone-label'}>{desktop ? item.label : item.phoneLabel}</span>
          </button>
        );
      })}
    </div>
    <div className="workspace-nav-actions">
      <button type="button" className="workspace-appearance-button" aria-label="外观" title="外观"
        onClick={onOpenAppearance}>
        <Settings2 size={17} strokeWidth={1.75} /><span className="workspace-nav-label">外观</span>
      </button>
      {desktop && <button type="button" className="workspace-nav-toggle" onClick={toggleNavigation}
      aria-expanded={expanded} aria-controls="workspace-nav-tabs"
      aria-label={expanded ? '折叠导航' : '展开导航'} title={expanded ? '折叠导航' : '展开导航'}>
      {expanded ? <PanelLeftClose size={17} strokeWidth={1.75} /> : <PanelLeftOpen size={17} strokeWidth={1.75} />}
      <span>折叠导航</span>
      </button>}
    </div>
  </nav>;
};

export default Toolbar;
