import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CivicLabels } from './CivicLabels.tsx';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the actual civic button clear of a growing overview title and a pending marker', () => {
  const frame = new DOMRect(0, 0, 390, 900);
  const title = new DOMRect(13, 96, 132, 82);
  let notify: () => void = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect = disconnect;
    constructor(callback: () => void) { notify = callback; }
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.td-town-viewport')) return frame;
    if (this.matches('.td-town-title')) return title;
    if (this.matches('.td-squad-coverage')) return new DOMRect(12, 46, 133, 50);
    if (this.matches('.td-squad-coverage > div')) return new DOMRect(12, 99, 270, 187);
    if (this.matches('.td-town-tools')) return new DOMRect(259, 55, 119, 34);
    if (this.matches('.td-town-request-landmark')) return new DOMRect(85, 195, 44, 44);
    if (this.matches('.td-town-label')) return new DOMRect(65, 249, 84, 36);
    if (this.matches('.td-town-dock')) return new DOMRect(12, 794, 366, 94);
    return new DOMRect(47, 100, 120, 42);
  });
  const visit = vi.fn();
  const { unmount } = render(<section className="td-squad">
    <div className="td-squad-status">
      <details className="td-squad-coverage">
        <summary>Some activity may be missing</summary>
        <div>Coverage details</div>
      </details>
    </div>
    <div className="td-town">
      <div className="td-town-viewport">
        <div className="td-town-title">Bramblewick<br />Map<br />The harbor</div>
        <div className="td-town-tools"><button>Walk</button></div>
        <button className="td-town-work td-town-request-landmark">Pending requests</button>
        <button className="td-town-label">Reviewer</button>
        <button className="td-town-work td-town-gate" style={{ left: 107, top: 100 }} onClick={visit}>
          Glasshouse · Canal bank
        </button>
        <CivicLabels />
      </div>
      <div className="td-town-dock">Explore</div>
    </div>
  </section>);
  const gate = screen.getByRole('button', { name: 'Glasshouse · Canal bank' });
  // The requested 120 × 42 target cannot fit between these vertically stacked
  // controls. Shift to the nearest open side instead of covering a hit region.
  expect(gate.style.translate).toMatch(/^104px(?: 0px)?$/);
  expect(gate.style.left).toBe('107px');
  expect(gate.style.top).toBe('100px');
  fireEvent.click(gate);
  expect(visit).toHaveBeenCalledOnce();

  title.width = 190;
  act(notify);
  expect(gate.classList.contains('td-town-gate-offscreen')).toBe(true);
  title.width = 132;
  act(notify);
  expect(gate.classList.contains('td-town-gate-offscreen')).toBe(false);
  expect(gate.style.translate).toMatch(/^104px(?: 0px)?$/);

  const observations = screen.getByText('Some activity may be missing').closest('details')!;
  gate.focus();
  observations.open = true;
  fireEvent(observations, new Event('toggle'));
  expect(gate.classList.contains('td-town-gate-offscreen')).toBe(true);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Walk' }));
  observations.open = false;
  fireEvent(observations, new Event('toggle'));
  expect(gate.classList.contains('td-town-gate-offscreen')).toBe(false);

  unmount();
  expect(disconnect).toHaveBeenCalledOnce();
});

it('hides a crowded file label until it fits at its own door', () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.td-town-viewport')) return new DOMRect(0, 0, 390, 700);
    if (this.matches('.td-town-tools')) return new DOMRect(10, 500, 140, 60);
    return new DOMRect(0, 0, 90, 42);
  });
  const map = (top: number) => <div className="td-town">
    <div className="td-town-viewport">
      <div className="td-town-tools"><button>Walk</button></div>
      <button className="td-town-gate" data-file="" style={{ left: 100, top: 370 }}>first.ts</button>
      <button className="td-town-gate" data-file="" style={{ left: 100, top }}>second.ts</button>
      <CivicLabels />
    </div>
  </div>;
  const { rerender } = render(map(430));
  const file = screen.getByText('second.ts');
  file.focus();
  for (const top of [490, 390, 660]) {
    rerender(map(top));
    expect(file.classList.contains('td-town-gate-offscreen')).toBe(true);
    expect(document.activeElement).toBe(screen.getByText('Walk'));
    rerender(map(430));
    expect(file.classList.contains('td-town-gate-offscreen')).toBe(false);
    expect(file.style.translate).toMatch(/^0px(?: 0px)?$/);
  }
});
