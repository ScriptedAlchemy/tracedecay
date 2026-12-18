import { useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import type { DelegationTopologyModel } from './delegationTopology.ts';

const MARK = 'button[data-topology-control]:not([data-topology-control="fold"])';

/** Native scrolling handles touch and wheels. Mouse drags pan the same
 * viewport, without turning a drag that started on a mark into a selection. */
export function useDelegationField(model: DelegationTopologyModel, selectedId: string | null) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  const press = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  useLayoutEffect(() => {
    const field = ref.current!;
    if (typeof ResizeObserver === 'undefined') return;
    const measure = () => setWidth(field.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (selectedId === null) return;
    const field = ref.current!;
    const selected = field.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!selected) return;
    // Keep the workspace and the reader's keyboard focus in place.
    const rect = selected.getBoundingClientRect();
    const bounds = field.getBoundingClientRect();
    if (rect.width < bounds.width && (rect.left < bounds.left || rect.right > bounds.right)) {
      field.scrollLeft += rect.left - bounds.left + (rect.width - bounds.width) / 2;
    }
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
      field.scrollTop += rect.top - bounds.top + (rect.height - bounds.height) / 2;
    }
  }, [selectedId, width, model]);

  const handlers: HTMLAttributes<HTMLDivElement> = {
    onPointerDown(event) {
      press.current = null;
      const field = event.currentTarget;
      if (event.pointerType !== 'mouse' || event.button !== 0 ||
        (field.scrollHeight <= field.clientHeight && field.scrollWidth <= field.clientWidth)) return;
      press.current = {
        id: event.pointerId, x: event.clientX, y: event.clientY,
        left: field.scrollLeft, top: field.scrollTop, moved: false,
      };
    },
    onPointerMove(event) {
      const start = press.current;
      if (!start || start.id !== event.pointerId || !(event.buttons & 1)) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      const field = event.currentTarget;
      if (!start.moved) {
        if (Math.hypot(dx, dy) < 6) return;
        field.setPointerCapture(event.pointerId);
        start.moved = true;
      }
      field.scrollLeft = start.left - dx;
      field.scrollTop = start.top - dy;
    },
    onPointerCancel() { press.current = null; },
    onClickCapture(event) {
      if (press.current?.moved && event.detail > 0) {
        event.preventDefault();
        event.stopPropagation();
      }
      press.current = null;
    },
    onKeyDown(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!(event.target instanceof HTMLButtonElement) || !event.target.matches(MARK)) return;
      const current = event.target.dataset.topologyId;
      const marks = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(MARK));
      const index = marks.indexOf(event.target);
      let next: HTMLButtonElement | undefined;
      switch (event.key) {
        case 'Home': next = marks[0]; break;
        case 'End': next = marks.at(-1); break;
        case 'ArrowDown': next = marks[index + 1]; break;
        case 'ArrowUp': next = marks[index - 1]; break;
        case 'ArrowLeft':
        case 'ArrowRight': {
          const id = event.key === 'ArrowLeft'
            ? model.marks.find(mark => mark.id === current)?.parentId
            : model.marks.find(mark => mark.parentId === current)?.id;
          next = marks.find(mark => mark.dataset.topologyId === id);
          break;
        }
        default: return;
      }
      if (next) {
        event.preventDefault();
        next.focus();
      }
    },
  };
  return { ref, width, handlers };
}
