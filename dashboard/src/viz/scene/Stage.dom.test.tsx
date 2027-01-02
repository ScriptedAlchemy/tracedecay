import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Stage } from './Stage.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const afterFrame = () => new Promise(requestAnimationFrame);

/** jsdom has neither a canvas nor a layout. This one is 300 by 200 pixels. */
function stubCanvas() {
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() {
      this.callback([{ contentRect: new DOMRect(0, 0, 300, 200) } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    disconnect() {}
  });
  const context = { setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, roundRect() {}, stroke() {} };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
}

it('redraws when the canvas has returned on screen within one visibility batch', async () => {
  let notify: IntersectionObserverCallback | undefined;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: IntersectionObserverCallback) { notify = callback; }
    observe() {}
    disconnect() {}
  });
  stubCanvas();
  const initialDraw = vi.fn();
  const { rerender } = render(<Stage label="Thread Loom" draw={initialDraw} />);
  await afterFrame();
  expect(initialDraw).toHaveBeenCalledTimes(1);

  expect(notify).toBeDefined();
  notify?.([{ isIntersecting: false }, { isIntersecting: true }] as IntersectionObserverEntry[], {} as IntersectionObserver);
  const updatedDraw = vi.fn();
  rerender(<Stage label="Thread Loom" draw={updatedDraw} />);
  await afterFrame();
  expect(updatedDraw).toHaveBeenCalledTimes(1);
});

it('takes one Back step per Escape press across a focus change', () => {
  const onBack = vi.fn();
  render(<Stage label="Loom" draw={() => {}} onPick={() => {}} onBack={onBack} />);
  const stage = screen.getByRole('listbox', { name: 'Loom' });

  stage.focus();
  fireEvent.keyDown(stage, { key: 'Escape' });
  expect(onBack).toHaveBeenCalledTimes(1);

  stage.blur();
  stage.focus();
  expect(fireEvent.keyDown(stage, { key: 'Escape', repeat: true })).toBe(false);
  expect(onBack).toHaveBeenCalledTimes(1);

  fireEvent.keyUp(stage, { key: 'Escape' });
  fireEvent.keyDown(stage, { key: 'Escape' });
  expect(onBack).toHaveBeenCalledTimes(2);
});

it('picks what a click presses, and a drag moves the view without picking', async () => {
  stubCanvas();
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
  HTMLCanvasElement.prototype.setPointerCapture = () => {};
  const onPick = vi.fn(), onDrag = vi.fn();
  const { container } = render(<Stage label="Loom" onPick={onPick} onDrag={onDrag}
    draw={({ hit }) => hit('thread', 'Thread', 100, 50, 40, 40)} />);
  await afterFrame();
  const canvas = container.querySelector('canvas')!;
  const at = (clientX: number, clientY: number) => ({ clientX, clientY, pointerId: 1, isPrimary: true, button: 0 });

  fireEvent.pointerDown(canvas, at(120, 70));
  fireEvent.pointerMove(canvas, at(122, 71));
  fireEvent.pointerUp(canvas, at(122, 71));
  expect(onPick.mock.calls).toEqual([['thread']]);
  expect(onDrag).not.toHaveBeenCalled();

  fireEvent.pointerDown(canvas, at(120, 70));
  fireEvent.pointerMove(canvas, at(150, 70));
  fireEvent.pointerUp(canvas, at(120, 70));
  expect(onDrag.mock.calls).toEqual([[30, 0]]);
  expect(onPick).toHaveBeenCalledTimes(1);

  fireEvent.pointerDown(canvas, at(10, 10));
  fireEvent.pointerUp(canvas, at(10, 10));
  expect(onPick).toHaveBeenCalledTimes(1);
});
