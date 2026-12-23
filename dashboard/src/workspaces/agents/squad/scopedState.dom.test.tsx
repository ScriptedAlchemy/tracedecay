import { act, renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useScopedState } from './scopedState.ts';

it('starts again before drawing another project and refuses a late write from any earlier stay', () => {
  const drawn: string[] = [];
  const { result, rerender } = renderHook(({ scope }) => {
    const state = useScopedState<string>(scope, before => before === undefined ? 'empty' : 'moved');
    drawn.push(scope + ':' + state[0]);
    return state;
  }, { initialProps: { scope: 'a' } });
  const late = result.current[1];
  act(() => late('agents of a'));
  expect(result.current[0]).toBe('agents of a');
  rerender({ scope: 'b' });
  expect(result.current[0]).toBe('moved');
  expect(drawn.filter(row => row.startsWith('b:'))).not.toContain('b:agents of a');
  act(() => late('late reply'));
  expect(result.current[0]).toBe('moved');
  // Returning to the first project is a new stay under the same name.
  rerender({ scope: 'a' });
  act(() => late(current => current + ' late reply'));
  expect(result.current[0]).toBe('moved');
  act(() => result.current[1]('fresh'));
  expect(result.current[0]).toBe('fresh');
});
