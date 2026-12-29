import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Stage } from './Stage.tsx';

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
