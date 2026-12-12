import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { rovingRowsKeyDown } from './rovingRows.ts';

const ROW_COUNT = 25;

function renderRows() {
  const names = Array.from({ length: ROW_COUNT }, (_, index) => `row ${index}`);
  const view = render(
    <div
      data-testid="list"
      onKeyDown={(event) => rovingRowsKeyDown(event.currentTarget, event, 'button[data-row]')}
    >
      {names.map((row) => (
        <button key={row} type="button" data-row={row}>
          {row}
        </button>
      ))}
      <button type="button">beside the rows</button>
    </div>,
  );
  const rows = () =>
    [...view.getByTestId('list').querySelectorAll<HTMLButtonElement>('button[data-row]')];
  const focused = () => document.activeElement as HTMLButtonElement;
  const press = (key: string) => fireEvent.keyDown(focused(), { key });
  return { ...view, rows, focused, press };
}

describe('rovingRowsKeyDown', () => {
  it('moves focus through the rows the selector names, and never wraps', () => {
    const { rows, focused, press } = renderRows();
    rows()[0]!.focus();

    press('ArrowDown');
    expect(focused()).toBe(rows()[1]);
    press('End');
    expect(focused()).toBe(rows()[ROW_COUNT - 1]);
    press('ArrowDown');
    expect(focused()).toBe(rows()[ROW_COUNT - 1]);
    press('ArrowUp');
    expect(focused()).toBe(rows()[ROW_COUNT - 2]);
    press('Home');
    expect(focused()).toBe(rows()[0]);
    press('ArrowUp');
    expect(focused()).toBe(rows()[0]);
  });

  it('pages ten rows at a time and clamps at either end', () => {
    const { rows, focused, press } = renderRows();
    rows()[0]!.focus();

    press('PageDown');
    expect(focused()).toBe(rows()[10]);
    press('PageDown');
    press('PageDown');
    expect(focused()).toBe(rows()[ROW_COUNT - 1]);
    press('PageUp');
    expect(focused()).toBe(rows()[ROW_COUNT - 11]);
    press('PageUp');
    press('PageUp');
    expect(focused()).toBe(rows()[0]);
  });

  it('starts from the first row while focus is outside the rows', () => {
    const { rows, focused, press, getByText } = renderRows();
    const beside = () => getByText('beside the rows');

    beside().focus();
    press('ArrowDown');
    expect(focused()).toBe(rows()[0]);

    beside().focus();
    press('PageDown');
    expect(focused()).toBe(rows()[10]);

    beside().focus();
    press('PageUp');
    expect(focused()).toBe(rows()[0]);
  });

  it('leaves a key it does not own to the control that does', () => {
    const { rows, focused } = renderRows();
    rows()[1]!.focus();
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    rows()[1]!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(focused()).toBe(rows()[1]);
  });

  it('brings the row it moved to into view', () => {
    const { rows, press } = renderRows();
    const intoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    rows()[0]!.focus();

    press('ArrowDown');

    expect(intoView).toHaveBeenCalledTimes(1);
    expect(intoView.mock.calls[0]?.[0]).toEqual({ block: 'nearest' });
    intoView.mockRestore();
  });
});
