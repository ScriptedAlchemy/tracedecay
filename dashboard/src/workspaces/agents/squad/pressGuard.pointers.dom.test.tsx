import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { expect, it, vi } from 'vitest';
import { pressGuard } from './pressGuard.ts';

const at = (pointerId: number, pointerType = 'touch') => ({ pointerId, pointerType, isPrimary: true, button: 0 });

/** Older browsers send a click without its pointer. `late` moves the click that many milliseconds on. */
function click(control: Element, pointerId?: number, { detail = 1, late = 0 } = {}) {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, detail });
  if (pointerId !== undefined) Object.defineProperty(event, 'pointerId', { value: pointerId });
  if (late) Object.defineProperty(event, 'timeStamp', { value: event.timeStamp + late });
  fireEvent(control, event);
}

let guard: ReturnType<typeof pressGuard>;
function Guarded({ children }: { children: ReactNode }) {
  const [press] = useState(pressGuard);
  guard = press;
  return <section {...press.handlers}>{children}</section>;
}

function setup(extra?: ReactNode) {
  const a = vi.fn(), b = vi.fn();
  render(<Guarded><button onClick={a}>A<i data-testid="inside">x</i></button><button onClick={b}>B</button>
    <div data-testid="ground" />{extra}</Guarded>);
  return { a, b, A: screen.getByRole('button', { name: /A/ }), B: screen.getByRole('button', { name: 'B' }), ground: screen.getByTestId('ground') };
}

it.each([['its own pointer', 1], ['no pointer', undefined]])('blocks a release over a control that took the place of the pressed one, by %s', (_, id) => {
  const { A, B, b } = setup();
  fireEvent.pointerDown(A, at(1));
  fireEvent.pointerUp(B, at(1));
  click(B, id);
  expect(b).not.toHaveBeenCalled();
  // One press answers for one click.
  click(B, id);
  expect(b).toHaveBeenCalledOnce();
});

it('blocks the late click of a frozen page by when it happened, and forgets the press afterwards', () => {
  const { A, B, b } = setup();
  fireEvent.pointerDown(A, at(1));
  fireEvent.pointerUp(B, at(1));
  click(B, 1, { late: 5000 });
  expect(b).toHaveBeenCalledOnce();
});

it('judges each finger by its own press', () => {
  const { A, B, a, b, ground } = setup();
  fireEvent.pointerDown(A, at(1));
  fireEvent.pointerDown(ground, at(2));
  click(B, 1);
  expect(b).not.toHaveBeenCalled();
  fireEvent.pointerDown(A, at(1));
  fireEvent.pointerDown(B, at(2));
  click(B, 2);
  click(A, 1);
  expect([a, b].map(fn => fn.mock.calls.length)).toEqual([1, 1]);
});

it('lets keyboards and assistive technology through without ending a press', () => {
  const { A, B, a, b } = setup();
  fireEvent.pointerDown(A, at(1));
  click(A, undefined, { detail: 0 });
  click(B, undefined, { detail: 0 });
  click(B, -1);
  expect([a, b].map(fn => fn.mock.calls.length)).toEqual([1, 2]);
  click(B, 1);
  expect(b).toHaveBeenCalledTimes(2);
});

it.each(['pointerCancel', 'pointerUp'] as const)('passes a click without a pointer after %s on the pressed control', end => {
  const { A, B, b } = setup();
  fireEvent.pointerDown(A, at(1));
  fireEvent[end](A, at(1));
  click(B);
  expect(b).toHaveBeenCalledOnce();
});

it('keeps a press on a control that was replaced by the same one, but not by its neighbor', () => {
  const go = vi.fn();
  let show!: (rows: string[]) => void;
  function Rows() {
    const [rows, set] = useState(['one', 'two']);
    show = set;
    return <ul>{rows.map((row, i) => <li key={rows.length + row + i}>{row}<button onClick={() => go(row)}>Open</button></li>)}</ul>;
  }
  render(<Guarded><Rows /></Guarded>);
  const first = () => screen.getAllByRole('button', { name: 'Open' })[0]!;
  fireEvent.pointerDown(first(), at(1));
  act(() => show(['one', 'two', 'three']));
  click(first(), 1);
  expect(go.mock.calls).toEqual([['one']]);
  fireEvent.pointerDown(first(), at(1));
  act(() => show(['two', 'three']));
  click(first(), 1);
  expect(go.mock.calls).toEqual([['one']]);
});

it.each([['updated in place', false], ['replaced', true]])('refuses a press when its card turns to someone else, with the button %s', (_, replaced) => {
  const visit = vi.fn();
  let show!: (who: string, version: number) => void;
  function Card() {
    const [[who, version], set] = useState(['Ada', 1] as [string, number]);
    show = (next, v) => set([next, v]);
    return <div key={replaced ? version : 0} data-subject={who}><button onClick={() => visit(who)}>Visit resident</button></div>;
  }
  render(<Guarded><Card /></Guarded>);
  const button = () => screen.getByRole('button', { name: 'Visit resident' });
  fireEvent.pointerDown(button(), at(1));
  act(() => show('Ada', 2));
  click(button(), 1);
  expect(visit.mock.calls).toEqual([['Ada']]);
  fireEvent.pointerDown(button(), at(1));
  act(() => show('Grace', 3));
  click(button(), 1);
  expect(visit.mock.calls).toEqual([['Ada']]);
});

it('activates nothing with any finger that was down when its view was abandoned', () => {
  const { A, B, a, b } = setup();
  fireEvent.pointerDown(A, at(1));
  fireEvent.pointerDown(B, at(2));
  guard.abandon();
  click(A, 1);
  click(B);
  expect([a, b].map(fn => fn.mock.calls.length)).toEqual([0, 0]);
  fireEvent.pointerDown(A, at(3));
  click(A);
  expect(a).toHaveBeenCalledOnce();
});

it('leaves drags back, dialogs and labels alone', () => {
  const open = vi.fn();
  const { A, B, a } = setup(<>{createPortal(<div role="dialog"><button onClick={open}>Dialog</button></div>, document.body)}
    <label data-testid="label">Only<input type="checkbox" /></label></>);
  fireEvent.pointerDown(A, at(1, 'mouse'));
  fireEvent.pointerMove(B, at(1, 'mouse'));
  click(screen.getByTestId('inside'), 1);
  expect(a).toHaveBeenCalledOnce();
  const dialog = screen.getByRole('button', { name: 'Dialog' });
  fireEvent.pointerDown(dialog, at(1));
  click(dialog, 1);
  expect(open).toHaveBeenCalledOnce();
  const label = screen.getByTestId('label');
  fireEvent.pointerDown(label, at(1));
  fireEvent.click(label, { detail: 1 });
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
});
