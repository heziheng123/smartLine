import { useRef } from 'react';

interface Props {
  name: string;
  side: 'left' | 'right';
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onPreview: (width: number) => void;
  onCommit: (width: number) => void;
}

export default function PlanningColumnResize({ name, side, width, min, max, defaultWidth, onPreview, onCommit }: Props) {
  const start = useRef<{ x: number; width: number; id: number } | null>(null);
  const direction = side === 'left' ? 1 : -1;
  const clamp = (next: number) => Math.max(min, Math.min(max, Math.round(next)));
  return <div
    className="ds-column-resize"
    role="separator"
    aria-label={`调整${name}宽度`}
    aria-orientation="vertical"
    aria-valuemin={min}
    aria-valuemax={max}
    aria-valuenow={width}
    aria-valuetext={`${width} 像素`}
    tabIndex={0}
    title={`拖动调整${name}宽度，双击恢复默认`}
    onPointerDown={(event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      start.current = { x: event.clientX, width, id: event.pointerId };
      event.currentTarget.dataset.resizing = 'true';
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      const drag = start.current;
      if (drag?.id === event.pointerId) onPreview(clamp(drag.width + (event.clientX - drag.x) * direction));
    }}
    onPointerUp={(event) => {
      const drag = start.current;
      if (drag?.id !== event.pointerId) return;
      start.current = null;
      delete event.currentTarget.dataset.resizing;
      onCommit(clamp(drag.width + (event.clientX - drag.x) * direction));
    }}
    onLostPointerCapture={(event) => {
      if (!start.current) return;
      start.current = null;
      delete event.currentTarget.dataset.resizing;
      onPreview(width);
    }}
    onDoubleClick={() => onCommit(clamp(defaultWidth))}
    onKeyDown={(event) => {
      const next = event.key === 'ArrowRight' ? width + 16 * direction
        : event.key === 'ArrowLeft' ? width - 16 * direction
          : event.key === 'Home' ? min : event.key === 'End' ? max : null;
      if (next === null) return;
      event.preventDefault();
      onCommit(clamp(next));
    }}
  />;
}
