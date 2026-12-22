import type { MouseEvent, PointerEvent } from 'react';

type Press = {
  control: Element | null;
  name: string | undefined;
  subject: string | undefined;
  /** When and over what the pointer was lifted. Absent while it is down. */
  released?: { at: number; control: Element | null };
};

// The browser sends a click straight after the release that caused it.
const clickDelay = 500;

const controlAt = (target: EventTarget | null) => target instanceof Element ? target.closest('button, a, summary') : null;

/** Who or what a card's controls act on. A card can change it and keep its buttons. */
const subjectOf = (control: Element | null) => control?.closest<HTMLElement>('[data-subject]')?.dataset.subject;

/** What a control says it does, and the row it does it for. */
function nameOf(control: Element | null) {
  return control ? JSON.stringify([control.tagName, control.getAttribute('aria-label'), control.getAttribute('title'),
    control.textContent, control.closest('li')?.textContent]) : undefined;
}

/**
 * A press activates only the control it began on. A view can change under a
 * finger that is still down, and the browser then sends the tap to whichever
 * control took that place. Each pointer is judged by its own press. Keyboard
 * and script activation have none.
 */
export function pressGuard() {
  const presses = new Map<number, Press>();
  let last: number | undefined;
  function begin(event: PointerEvent) {
    const { pointerId: id, nativeEvent, target } = event;
    const view = (target as Element).ownerDocument.defaultView!;
    for (const [key, { released }] of presses) if (released && nativeEvent.timeStamp - released.at > clickDelay) presses.delete(key);
    const control = controlAt(target);
    const press: Press = { control, name: nameOf(control), subject: subjectOf(control) };
    presses.set(id, press);
    last = id;
    // The pressed control can be gone by then, and its events go to the document instead.
    const ended = new AbortController();
    const listen = { capture: true, signal: ended.signal };
    view.addEventListener('pointerup', up => {
      if (up.pointerId !== id) return;
      ended.abort();
      press.released = { at: up.timeStamp, control: controlAt(up.target) };
      last = id;
    }, listen);
    view.addEventListener('pointercancel', cancelled => {
      if (cancelled.pointerId !== id) return;
      ended.abort();
      if (presses.get(id) === press) presses.delete(id);
    }, listen);
  }
  /** The press behind a click. Some browsers send the click without its pointer. */
  function pressOf(event: MouseEvent) {
    const { pointerId } = event.nativeEvent as globalThis.PointerEvent;
    const id = pointerId ?? last;
    const press = id === undefined ? undefined : presses.get(id);
    if (!press || (press.released && event.nativeEvent.timeStamp - press.released.at > clickDelay)) return;
    // A press that ended on its own control cannot explain a click elsewhere.
    if (pointerId === undefined && press.control?.isConnected && press.released?.control === press.control) return;
    presses.delete(id!);
    return press;
  }
  return {
    /** The view now belongs to something else. No press that began before activates anything in it. */
    abandon() {
      for (const press of presses.values()) press.control = null;
    },
    handlers: {
      onPointerDownCapture: begin,
      onClickCapture(event: MouseEvent) {
        if (!event.detail) return;
        const press = pressOf(event);
        const control = controlAt(event.target);
        if (!press || !control) return;
        if (subjectOf(control) === press.subject) {
          if (control === press.control) return;
          // A refresh can replace a control with the same one during the press.
          if (press.control && !press.control.isConnected && nameOf(control) === press.name) return;
        }
        event.preventDefault();
        event.stopPropagation();
      },
    },
  };
}
