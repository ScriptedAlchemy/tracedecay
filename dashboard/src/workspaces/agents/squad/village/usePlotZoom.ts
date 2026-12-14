import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

// One deliberate gesture travels one level. Trackpad momentum after the
// threshold must not enter a second folder while its parent is loading.
export function usePlotZoom(
  map: RefObject<HTMLDivElement | null>,
  magnify: (index: number) => boolean,
  back: () => boolean,
  enabled = true,
) {
  const action = useRef({ magnify, back });
  useLayoutEffect(() => {
    action.current = { magnify, back };
  });
  useEffect(() => {
    const element = map.current;
    if (!element || !enabled) return;
    function inward(x: number, y: number) {
      const buttons = element!.querySelectorAll('button[data-plot]');
      let distance = Infinity,
        index = -1;
      buttons.forEach((button) => {
        if (button.getAttribute('aria-hidden') === 'true') return;
        const rect = button.getBoundingClientRect();
        const d = Math.hypot(rect.x + rect.width / 2 - x, rect.y + rect.height / 2 - y);
        if (d < distance) {
          distance = d;
          index = Number(button.getAttribute('data-plot'));
        }
      });
      return index >= 0 && action.current.magnify(index);
    }
    let last = -Infinity,
      amount = 0,
      traveled = false;
    function wheel(event: WheelEvent) {
      if (!event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1);
      if (event.timeStamp - last > 180 || Math.sign(delta) !== Math.sign(amount)) {
        amount = 0;
        traveled = false;
      }
      last = event.timeStamp;
      amount += delta;
      if (!traveled && Math.abs(amount) >= (event.ctrlKey ? 5 : 36)) {
        traveled = amount < 0 ? inward(event.clientX, event.clientY) : action.current.back();
      }
      if (traveled || event.ctrlKey) event.preventDefault();
    }
    let initial = 0,
      pinched = false;
    function pinch(event: TouchEvent) {
      if (event.touches.length !== 2) {
        initial = 0;
        return;
      }
      event.preventDefault();
      const a = event.touches[0]!,
        b = event.touches[1]!;
      const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (!initial) {
        initial = distance;
        pinched = false;
      } else if (!pinched && Math.abs(distance - initial) > 24) {
        pinched = true;
        if (distance < initial) action.current.back();
        else inward((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
      }
    }
    const touchEvents = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;
    for (const name of touchEvents) element.addEventListener(name, pinch, { passive: false });
    element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', wheel);
      for (const name of touchEvents) element.removeEventListener(name, pinch);
    };
  }, [map, enabled]);
}
