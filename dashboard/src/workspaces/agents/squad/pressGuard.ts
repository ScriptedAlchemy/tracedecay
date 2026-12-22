import type { MouseEvent, PointerEvent } from 'react';

type Press = { id: number; control: Element | null };

const controlAt = (target: EventTarget) => target instanceof Element ? target.closest('button, a, summary') : null;

/**
 * A press activates only the control it began on. A view can change under a
 * finger that is still down, and the browser then sends the tap to whichever
 * control took that place. Keyboard and script activation have no press.
 */
export function pressGuard() {
  let press: Press | undefined;
  return {
    /** The view under a press now belongs to another project. The press activates nothing there. */
    abandon() { if (press) press.control = null; },
    onPointerDownCapture(event: PointerEvent) {
      press = { id: event.pointerId, control: controlAt(event.target) };
    },
    onClickCapture(event: MouseEvent) {
      const began = press;
      press = undefined;
      const control = controlAt(event.target);
      if (!event.detail || !began || !control || control === began.control) return;
      // Some browsers send a click without its pointer. It then belongs to the last press.
      const { pointerId } = event.nativeEvent as globalThis.PointerEvent;
      if (pointerId !== undefined && pointerId !== began.id) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
