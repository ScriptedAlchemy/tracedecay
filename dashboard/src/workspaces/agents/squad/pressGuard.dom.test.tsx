import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { SquadView } from './SquadView.tsx';

const view = (scope: string) => <SquadView model={{ scope, actors: [], operations: [], requests: [], coverage: {
  actors: 'complete', operations: 'complete', requests: 'complete', stale: false, reasons: [] } }}
  selectedId={null} onSelect={() => {}} projectWork={{ continuous: true }} />;

it('a press begun in one project does not act in the next, and the press after it does', () => {
  const ui = render(view('a'));
  const button = screen.getAllByRole('button').find(control => control.hasAttribute('aria-expanded'))!;
  const before = button.getAttribute('aria-expanded');
  fireEvent.pointerDown(button, { pointerId: 1 });
  ui.rerender(view('b'));
  expect(button.isConnected).toBe(true);
  fireEvent.click(button, { detail: 1 });
  expect(button.getAttribute('aria-expanded')).toBe(before);
  fireEvent.pointerDown(button, { pointerId: 2 });
  fireEvent.click(button, { detail: 1 });
  expect(button.getAttribute('aria-expanded')).not.toBe(before);
});
