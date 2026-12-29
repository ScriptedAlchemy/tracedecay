import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { BranchTip, WorktreeSearch } from '../model.ts';
import { WorktreeLanding } from './WorktreeLanding.tsx';

const old: BranchTip = {
  checkoutId: 'linked', name: 'old', worktree: 'lib', primary: false, current: false,
  prunable: false, at: null, ahead: null, behind: null,
};
const next = { ...old, name: 'new' };

it.each([false, true])('checks the displayed branch when the previous check has settled: %s', async settled => {
  const reads: { signal: AbortSignal; answer: () => void }[] = [];
  const entered = vi.fn();
  const find = vi.fn((tip: BranchTip, signal: AbortSignal) => new Promise<WorktreeSearch>(resolve => {
    reads.push({ signal, answer: () => resolve({ state: 'found', enter: () => entered(tip.name) }) });
  }));
  const enter = (open: () => void) => open();
  const landing = (tip: BranchTip) => <WorktreeLanding key={tip.checkoutId} tip={tip} find={find} enter={enter} />;
  const { rerender } = render(landing(old));
  if (settled) {
    await act(async () => { reads[0]!.answer(); });
    expect(screen.getByRole('button', { name: 'Walk into worktree' })).toBeTruthy();
  }

  rerender(landing(next));
  await act(async () => { reads[0]!.answer(); });
  expect(screen.queryByRole('button', { name: 'Walk into worktree' })).toBeNull();
  expect(reads[0]!.signal.aborted).toBe(true);
  expect(find.mock.calls.map(([tip]) => tip.name)).toEqual(['old', 'new']);

  rerender(landing({ ...next }));
  await act(async () => { reads[1]!.answer(); });
  fireEvent.click(screen.getByRole('button', { name: 'Walk into worktree' }));
  expect(entered).toHaveBeenCalledExactlyOnceWith('new');
});
