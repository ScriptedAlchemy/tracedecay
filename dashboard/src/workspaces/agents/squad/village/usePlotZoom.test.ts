// @vitest-environment jsdom
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { usePlotZoom } from './usePlotZoom.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function Plots({ magnify, back }: { magnify: (index: number) => boolean; back: () => boolean }) {
  const map = useRef<HTMLDivElement>(null);
  usePlotZoom(map, magnify, back);
  return createElement(
    'div',
    { ref: map, className: 'map' },
    createElement('button', { 'data-plot': 0 }),
    createElement('button', { 'data-plot': 1 }),
    createElement('button', { 'data-plot': 2, 'aria-hidden': true }),
  );
}
// jsdom does not calculate element bounds.
function mount(magnify = vi.fn(() => true), back = vi.fn(() => true)) {
  act(() => root.render(createElement(Plots, { magnify, back })));
  const map = host.querySelector<HTMLElement>('.map')!;
  host.querySelectorAll('button').forEach((button, i) => {
    button.getBoundingClientRect = () => new DOMRect(i * 200, 0, 100, 100);
  });
  return { map, magnify, back };
}
function wheel(map: HTMLElement, at: number, init: WheelEventInit = {}) {
  const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: 50, clientY: 50, ...init });
  Object.defineProperty(event, 'timeStamp', { value: at });
  act(() => void map.dispatchEvent(event));
  return event;
}
function touch(map: HTMLElement, type: string, points: [number, number][]) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
  act(() => void map.dispatchEvent(event));
  return event;
}

it('travels one level per wheel gesture, however long the momentum tail runs', () => {
  const { map, magnify, back } = mount();
  expect(wheel(map, 1000, { deltaY: -20 }).defaultPrevented).toBe(false);
  expect(magnify).not.toHaveBeenCalled();
  expect(wheel(map, 1016, { deltaY: -20 }).defaultPrevented).toBe(true);
  expect(magnify).toHaveBeenCalledTimes(1);
  // A trackpad keeps emitting decaying events for a second or more.
  for (let t = 1032; t < 2400; t += 16) expect(wheel(map, t, { deltaY: -40 }).defaultPrevented).toBe(true);
  expect(magnify).toHaveBeenCalledTimes(1);
  expect(back).not.toHaveBeenCalled();
  wheel(map, 2800, { deltaY: -60 });
  expect(magnify).toHaveBeenCalledTimes(2);
});

it('zooms in on the nearest visible plot and ignores hidden ones', () => {
  const { map, magnify } = mount();
  wheel(map, 10, { deltaY: -60, clientX: 380, clientY: 50 });
  expect(magnify).toHaveBeenCalledWith(1);
  wheel(map, 1000, { deltaY: -60, clientX: 10, clientY: 50 });
  expect(magnify).toHaveBeenLastCalledWith(0);
});

it('goes back once per gesture and treats a reversal as a new gesture', () => {
  const { map, magnify, back } = mount();
  wheel(map, 100, { deltaY: 30 });
  wheel(map, 116, { deltaY: 30 });
  wheel(map, 132, { deltaY: 30 });
  expect(back).toHaveBeenCalledTimes(1);
  wheel(map, 148, { deltaY: -40 });
  expect(magnify).toHaveBeenCalledTimes(1);
  expect(back).toHaveBeenCalledTimes(1);
});

it('scales line and page deltas and ignores sideways scrolling', () => {
  const { map, back } = mount();
  wheel(map, 100, { deltaY: 3, deltaMode: 1 });
  expect(back).toHaveBeenCalledTimes(1);
  const sideways = wheel(map, 1000, { deltaY: 30, deltaX: 90 });
  expect(sideways.defaultPrevented).toBe(false);
  expect(back).toHaveBeenCalledTimes(1);
});

it('lets the page scroll when nothing can move', () => {
  const { map, magnify, back } = mount(
    vi.fn(() => false),
    vi.fn(() => false),
  );
  expect(wheel(map, 100, { deltaY: -50 }).defaultPrevented).toBe(false);
  expect(wheel(map, 110, { deltaY: 50 }).defaultPrevented).toBe(false);
  expect(magnify).toHaveBeenCalledTimes(1);
  expect(back).toHaveBeenCalledTimes(1);
});

it('claims a trackpad pinch (ctrl+wheel) at a small delta and always blocks browser zoom', () => {
  const { map, magnify } = mount();
  expect(wheel(map, 100, { deltaY: -2, ctrlKey: true }).defaultPrevented).toBe(true);
  expect(magnify).not.toHaveBeenCalled();
  wheel(map, 110, { deltaY: -4, ctrlKey: true });
  expect(magnify).toHaveBeenCalledTimes(1);
  wheel(map, 120, { deltaY: -4, ctrlKey: true });
  expect(magnify).toHaveBeenCalledTimes(1);
});

it('uses the latest callbacks without rebinding listeners', () => {
  const first = vi.fn(() => true);
  const { map } = mount(first);
  const second = vi.fn(() => true);
  act(() => root.render(createElement(Plots, { magnify: second, back: vi.fn(() => true) })));
  wheel(map, 100, { deltaY: -60 });
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledTimes(1);
});

it('treats one two-finger pinch as one level, in or out', () => {
  const { map, magnify, back } = mount();
  const start = touch(map, 'touchstart', [
    [40, 50],
    [60, 50],
  ]);
  expect(start.defaultPrevented).toBe(true);
  touch(map, 'touchmove', [
    [35, 50],
    [65, 50],
  ]);
  expect(magnify).not.toHaveBeenCalled();
  touch(map, 'touchmove', [
    [20, 50],
    [80, 50],
  ]);
  expect(magnify).toHaveBeenCalledTimes(1);
  expect(magnify).toHaveBeenCalledWith(0);
  touch(map, 'touchmove', [
    [0, 50],
    [100, 50],
  ]);
  expect(magnify).toHaveBeenCalledTimes(1);

  touch(map, 'touchend', [[0, 50]]);
  touch(map, 'touchstart', [
    [0, 50],
    [100, 50],
  ]);
  touch(map, 'touchmove', [
    [30, 50],
    [70, 50],
  ]);
  expect(back).toHaveBeenCalledTimes(1);
  expect(magnify).toHaveBeenCalledTimes(1);
});

it('leaves single-finger scrolling alone', () => {
  const { map, magnify, back } = mount();
  expect(touch(map, 'touchstart', [[40, 50]]).defaultPrevented).toBe(false);
  expect(touch(map, 'touchmove', [[40, 300]]).defaultPrevented).toBe(false);
  expect(magnify).not.toHaveBeenCalled();
  expect(back).not.toHaveBeenCalled();
});

it('stops listening once unmounted', () => {
  const { map, magnify } = mount();
  act(() => root.unmount());
  wheel(map, 100, { deltaY: -60 });
  expect(magnify).not.toHaveBeenCalled();
  root = createRoot(host);
});
