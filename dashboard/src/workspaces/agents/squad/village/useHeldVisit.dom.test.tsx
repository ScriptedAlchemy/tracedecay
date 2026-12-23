import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OperatorVisit } from '../model.ts';
import { useHeldVisit } from './useHeldVisit.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const see = (state: OperatorVisit['state'], owner = 'orchard') => ({ owner, visit: { actorId: 'lead', state } });
type Evidence = Parameters<typeof useHeldVisit>[0];

it.each(['sent', 'approved'] as const)('shows %s for two seconds after a signal that ends at once', state => {
  const { result, rerender } = renderHook((evidence: Evidence) => useHeldVisit(evidence), { initialProps: see('focused') as Evidence });
  rerender(see(state));
  expect(result.current?.state).toBe(state);
  rerender(see('composing'));
  act(() => { vi.advanceTimersByTime(1990); });
  expect(result.current?.state).toBe(state);
  act(() => { vi.advanceTimersByTime(20); });
  expect(result.current?.state).toBe('composing');
});

it('drops a held action as soon as the evidence is withdrawn and does not bring it back', () => {
  const { result, rerender } = renderHook((evidence: Evidence) => useHeldVisit(evidence), { initialProps: see('sent') as Evidence });
  rerender(undefined);
  expect(result.current).toBeUndefined();
  rerender({ owner: 'orchard', visit: undefined });
  expect(result.current).toBeUndefined();
});

it('never shows a held action to another owner with the same resident', () => {
  const { result, rerender } = renderHook((evidence: Evidence) => useHeldVisit(evidence), { initialProps: see('sent') as Evidence });
  rerender(see('focused', 'harbor'));
  expect(result.current?.state).toBe('focused');
  rerender(see('focused'));
  expect(result.current?.state).toBe('focused');
});
