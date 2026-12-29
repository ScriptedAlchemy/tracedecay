import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Stage } from './Stage.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('redraws when the canvas has returned on screen within one visibility batch', async () => {
  let notify: IntersectionObserverCallback | undefined;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() {
      this.callback([{ contentRect: new DOMRect(0, 0, 300, 200) } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
  });
  const context = { setTransform() {}, clearRect() {}, save() {}, restore() {} };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
  const initialDraw = vi.fn();
  const { rerender } = render(<Stage label="Thread Loom" draw={initialDraw} />);
  const afterFrame = () => new Promise(requestAnimationFrame);
  await afterFrame();
  expect(initialDraw).toHaveBeenCalledTimes(1);

  expect(notify).toBeDefined();
  notify?.([{ isIntersecting: false }, { isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver);
  const updatedDraw = vi.fn();
  rerender(<Stage label="Thread Loom" draw={updatedDraw} />);
  await afterFrame();
  expect(updatedDraw).toHaveBeenCalledTimes(1);
});
