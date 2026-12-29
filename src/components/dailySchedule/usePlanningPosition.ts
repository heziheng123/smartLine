import { useLayoutEffect, useRef, type RefObject } from 'react';

interface Position {
  scrollTop: number;
  anchors: { id: string; offset: number }[];
}

/** Keep the visible task anchored when rows wrap or a planning panel changes size. */
export function usePlanningPosition(
  ref: RefObject<HTMLElement>,
  visible: boolean,
  scope: string,
  itemCount: number,
) {
  const saved = useRef<{ scope: string; position?: Position }>({ scope });

  useLayoutEffect(() => {
    if (saved.current.scope !== scope) saved.current = { scope };
    const content = ref.current;
    if (!content || !visible) return;
    const parent = content.parentElement;
    const scrollArea = () => window.getComputedStyle(content).overflowY === 'visible' && parent ? parent : content;
    const visibleTop = (area: HTMLElement) => area.getBoundingClientRect().top
      + area.clientTop + (parseFloat(window.getComputedStyle(area).scrollPaddingTop) || 0);
    const rows = () => Array.from(content.querySelectorAll<HTMLElement>(
      '[data-work-position]:not(.ds-item--dragging, .ds-pool-item--dragging)',
    ));
    let currentArea = scrollArea();
    let currentWidth = currentArea.clientWidth;
    let currentHeight = currentArea.clientHeight;

    const remember = () => {
      if (!currentArea.clientHeight || !currentArea.clientWidth) return;
      const top = visibleTop(currentArea);
      const bottom = currentArea.getBoundingClientRect().bottom;
      const anchors: Position['anchors'] = [];
      const orderedRows = rows();
      let start = 0;
      let end = orderedRows.length;
      while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (orderedRows[middle].getBoundingClientRect().bottom <= top) start = middle + 1;
        else end = middle;
      }
      for (const row of orderedRows.slice(start, start + 3)) {
        const box = row.getBoundingClientRect();
        const id = row.dataset.workPosition;
        if (box.top >= bottom) break;
        if (id) anchors.push({ id, offset: box.top - top });
      }
      saved.current.position = { anchors, scrollTop: currentArea.scrollTop };
    };

    const restore = () => {
      if (!currentArea.clientHeight || !currentArea.clientWidth) return;
      const position = saved.current.position;
      if (!position) {
        currentArea.scrollTop = 0;
      } else {
        const byId = new Map(rows().map((row) => [row.dataset.workPosition, row]));
        const anchor = position.anchors.find(({ id }) => byId.has(id));
        const row = anchor && byId.get(anchor.id);
        if (row && anchor) {
          const box = row.getBoundingClientRect();
          const offset = Math.max(anchor.offset, -Math.max(0, box.height - 8));
          currentArea.scrollTop += box.top - visibleTop(currentArea) - offset;
        } else {
          currentArea.scrollTop = position.scrollTop;
        }
      }
      remember();
    };

    const measure = () => {
      const area = scrollArea();
      if (area === currentArea && area.clientWidth === currentWidth && area.clientHeight === currentHeight) return;
      currentArea = area;
      currentWidth = area.clientWidth;
      currentHeight = area.clientHeight;
      restore();
    };

    let frame = 0;
    const onScroll = (event: Event) => {
      if (event.target !== currentArea) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        measure();
        remember();
      });
    };

    restore();
    content.addEventListener('scroll', onScroll);
    parent?.addEventListener('scroll', onScroll);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(content);
    if (parent) observer?.observe(parent);
    if (!observer) window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(frame);
      content.removeEventListener('scroll', onScroll);
      parent?.removeEventListener('scroll', onScroll);
      observer?.disconnect();
      if (!observer) window.removeEventListener('resize', measure);
    };
  }, [ref, visible, scope, itemCount]);
}
