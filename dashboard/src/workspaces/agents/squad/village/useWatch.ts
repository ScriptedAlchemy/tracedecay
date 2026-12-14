import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { nextShot, shots, type Shot } from './playback.ts';
import type { Resident } from './residents.ts';

interface Watch {
  key: string | undefined;
  seen: Set<string>;
  holdUntil: number;
}

export function useWatch(
  people: readonly Resident[],
  disabled: boolean,
  selection: string | null,
  canvas: RefObject<HTMLCanvasElement | null>,
) {
  const [watch, set] = useState<Watch | null>(null);
  const enabled = !!watch;
  const current = useMemo(() => (enabled ? shots(people) : new Map<string, Shot>()), [people, enabled]);
  const shot = watch?.key && !disabled ? current.get(watch.key) : undefined;
  const stop = useCallback(() => set(null), []);

  useEffect(() => stop(), [disabled, selection]);
  useEffect(() => {
    if (!enabled || disabled) return;
    const doc = canvas.current?.ownerDocument;
    if (!doc || doc.hidden) return stop();
    const interrupt = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest('[data-town-watch]') &&
        (event.type === 'focusin' ||
          event.type === 'pointerdown' ||
          (event instanceof KeyboardEvent && ['Enter', ' '].includes(event.key)))
      )
        return;
      stop();
    };
    const events = ['pointerdown', 'wheel', 'keydown', 'focusin', 'visibilitychange'];
    for (const type of events) doc.addEventListener(type, interrupt, true);
    const observer =
      typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(([entry]) => {
            if (!entry?.isIntersecting) stop();
          })
        : null;
    if (canvas.current) observer?.observe(canvas.current);
    return () => {
      for (const type of events) doc.removeEventListener(type, interrupt, true);
      observer?.disconnect();
    };
  }, [enabled, disabled, canvas]);

  useEffect(() => {
    if (!watch || disabled) return;
    const next = nextShot(current, watch.seen);
    if (!next) return;
    // Coalesce bursts during the hold. Re-evaluate on each new observation
    // so a resolved request never pulls the camera back.
    const timer = setTimeout(
      () => {
        set({ key: next, seen: new Set(current.keys()), holdUntil: performance.now() + 5000 });
      },
      Math.max(0, watch.holdUntil - performance.now()),
    );
    return () => clearTimeout(timer);
  }, [current, watch, disabled]);

  return {
    watching: !!watch && !disabled,
    shot,
    stop,
    start() {
      if (disabled) return;
      const initial = shots(people);
      // Only follow current work on entry. Historical files and settled
      // actors become eligible on a subsequent change.
      const seen = new Set([...initial].filter(([, shot]) => shot.priority < 3).map(([key]) => key));
      const key = nextShot(initial, seen);
      set({ key, seen: new Set(initial.keys()), holdUntil: key ? performance.now() + 5000 : 0 });
    },
  };
}
