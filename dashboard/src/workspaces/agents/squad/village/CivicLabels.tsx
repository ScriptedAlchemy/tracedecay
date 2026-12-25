import { useLayoutEffect, useRef } from 'react';

type Rect = { left: number; top: number; right: number; bottom: number };

// Leave room for the visible keyboard outline around the relocated button.
const gap = 6;
const reach = 112;
const overlays = [
  '.td-town-title', '.td-town-tools', '.td-town-dock', '.td-town-caption',
  '.td-town-pages', '.td-town-hint', '.td-town-label',
  '.td-town-work:not(.td-town-gate)',
].join(', ');

function overlaps(a: Rect, b: Rect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function placeCivicLabel(anchor: Rect, frame: Rect, occupied: readonly Rect[], fixed: boolean) {
  const width = anchor.right - anchor.left;
  const height = anchor.bottom - anchor.top;
  const left = frame.left + gap, right = frame.right - gap - width;
  const top = frame.top + gap, bottom = frame.bottom - gap - height;
  // Moving a file label can put it on a different house. Covered files stay in Walk.
  if (fixed) {
    if (anchor.left < left || anchor.left > right || anchor.top < top || anchor.top > bottom) return;
    return occupied.some(rect => overlaps(anchor, rect)) ? undefined : anchor;
  }
  if (left > right || top > bottom) return;
  const x = Math.max(left, Math.min(right, anchor.left));
  const y = Math.max(top, Math.min(bottom, anchor.top));
  const nearby = occupied.filter(rect => overlaps(rect, {
    left: anchor.left - reach, top: anchor.top - reach,
    right: anchor.right + reach, bottom: anchor.bottom + reach,
  }));
  // The nearest free rectangle touches the anchor, a viewport edge or an
  // obstacle edge along each axis. Keep the search local to the actual gate.
  const columns = [x, ...nearby.flatMap(rect => [rect.left - width, rect.right])];
  const rows = [y, ...nearby.flatMap(rect => [rect.top - height, rect.bottom])];
  let best: Rect | undefined;
  let distance = reach ** 2;
  for (const column of columns) {
    if (column < left || column > right) continue;
    for (const row of rows) {
      if (row < top || row > bottom) continue;
      const score = (column - anchor.left) ** 2 + (row - anchor.top) ** 2;
      if (score >= distance) continue;
      const rect = { left: column, top: row, right: column + width, bottom: row + height };
      if (nearby.some(obstacle => overlaps(rect, obstacle))) continue;
      if (score === 0) return rect;
      best = rect;
      distance = score;
    }
  }
  return best;
}

export function CivicLabels() {
  const anchor = useRef<HTMLSpanElement>(null);
  const refresh = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const viewport = anchor.current?.parentElement;
    const town = viewport?.closest('.td-town');
    if (!viewport || !town) return;
    const squad = town.closest('.td-squad');
    let observed = new Set<Element>();
    const layout = () => {
      const frame = viewport.getBoundingClientRect();
      const controls = [
        ...town.querySelectorAll<HTMLElement>(overlays),
        ...(squad?.querySelectorAll<HTMLElement>(
          '.td-squad-coverage, .td-squad-coverage[open] > div, .td-squad-hud-actions',
        ) ?? []),
      ];
      const buttons = [...viewport.querySelectorAll<HTMLButtonElement>('.td-town-gate')];
      const current = new Set<Element>([viewport, ...controls, ...buttons]);
      for (const element of observed) if (!current.has(element)) sizes?.unobserve(element);
      for (const element of current) if (!observed.has(element)) sizes?.observe(element);
      observed = current;
      const occupied: Rect[] = [];
      for (const control of controls) {
        const rect = control.getBoundingClientRect();
        if (!rect.width || !rect.height || getComputedStyle(control).visibility === 'hidden') continue;
        // Resident label pointers extend above their measured border boxes.
        const above = control.classList.contains('td-town-label') ? 6 : 0;
        occupied.push({
          left: rect.left - gap, top: rect.top - gap - above,
          right: rect.right + gap, bottom: rect.bottom + gap,
        });
      }
      const measured = buttons.map(button => {
        const { width, height } = button.getBoundingClientRect();
        const left = frame.left + parseFloat(button.style.left) - width / 2;
        const top = frame.top + parseFloat(button.style.top);
        return { button, anchor: { left, top, right: left + width, bottom: top + height } };
      });
      for (const { button, anchor } of measured) {
        const placed = placeCivicLabel(anchor, frame, occupied, button.hasAttribute('data-file'));
        if (placed) {
          button.style.translate = `${placed.left - anchor.left}px ${placed.top - anchor.top}px`;
          occupied.push({
            left: placed.left - gap, top: placed.top - gap, right: placed.right + gap, bottom: placed.bottom + gap,
          });
        } else if (button === button.ownerDocument.activeElement) {
          town.querySelector<HTMLButtonElement>('.td-town-tools button')?.focus({ preventScroll: true });
        }
        button.classList.toggle('td-town-gate-offscreen', !placed);
      }
    };
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(layout) : undefined;
    // The expanded observations card is positioned outside its summary box.
    squad?.addEventListener('toggle', layout, true);
    refresh.current = layout;
    return () => {
      squad?.removeEventListener('toggle', layout, true);
      sizes?.disconnect();
    };
  }, []);
  useLayoutEffect(() => refresh.current());
  // The observed buttons stay measurable when displaced or outside the safe
  // area. Every civic stop is also available in the existing Walk selector.
  return <span ref={anchor} hidden />;
}
