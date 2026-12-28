import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BranchTip, MapQuery, RepositorySurvey, WorktreeListing } from '../model.ts';
import { useCheckoutLandings } from './useCheckoutLandings.tsx';

const current: BranchTip = { name: 'main', worktree: null, checkoutId: 'here', current: true, primary: true,
  prunable: false, at: 1, ahead: 0, behind: 0 };
const survey: RepositorySurvey = { checkoutId: 'here', repository: 'repo', branch: 'main', head: 'abc', baseline: 'main', shallow: false,
  count: 0, total: 0, partial: false, observedAt: 10, tips: [current], entries: [], largest: [], changes: [] };
const local = (name: string): BranchTip => ({ ...current, name, checkoutId: null, current: false, primary: false });
const tree = (name: string, branch: string | null = name) => ({ id: 'id-' + name, name, branch, checkoutId: 'at-' + name });
const listed = (worktrees: readonly { id: string; name: string; branch: string | null; checkoutId?: string }[], incomplete = false): WorktreeListing =>
  ({ state: 'listed', incomplete, worktrees });
const homes: never[] = [];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

type Read = (repository: string, signal: AbortSignal) => Promise<WorktreeListing>;
function open(read: Read | undefined, branches: readonly BranchTip[] = [current]) {
  const readMap = vi.fn(async (_query: MapQuery) => ({ ...survey, total: branches.length, tips: branches }));
  const view = renderHook(({ value }: { value: RepositorySurvey | undefined }) =>
    useCheckoutLandings('project', value, readMap, read, homes), { initialProps: { value: survey as RepositorySurvey | undefined } });
  const wait = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
  const labels = () => view.result.current.gates.map(gate => gate.label);
  const notice = () => {
    const { container, unmount } = render(<>{view.result.current.navigation}</>);
    const text = [...container.querySelectorAll('[role="status"]')].map(node => node.textContent);
    unmount();
    return text;
  };
  return { ...view, readMap, wait, labels, notice };
}

it('opens the coast before the worktrees are listed, and says that they are still being read', async () => {
  let resolve!: (page: WorktreeListing) => void;
  const promise = new Promise<WorktreeListing>(done => { resolve = done; });
  const read = vi.fn<Read>(() => promise);
  const { labels, notice, wait } = open(read);
  await wait(15_000);
  expect(labels()).toEqual(['Current checkout · main']);
  expect(notice()).toEqual(['Reading linked worktrees…']);
  resolve(listed([tree('lib', 'topic'), tree('bare', null)]));
  await wait();
  expect(labels()).toEqual(['Current checkout · main', 'Linked worktree · topic · lib', 'Linked worktree · Detached · bare']);
  expect(notice()).toEqual([]);
  expect(read.mock.calls.map(([repository]) => repository)).toEqual(['repo']);
});

it('never lets a failed or incomplete list look like removed worktrees', async () => {
  const read = vi.fn<Read>().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(listed([tree('one'), tree('two')]))
    .mockResolvedValueOnce(listed([{ id: 'id-one', name: 'one', branch: 'renamed' }], true)).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(listed([tree('two')])).mockResolvedValue({ state: 'denied' });
  const { result, labels, notice, wait } = open(read);
  await wait();
  expect(labels()).toEqual(['Current checkout · main']);
  expect(notice()).toEqual(['Linked worktrees could not be read.']);
  await wait(10_000);
  expect(labels()).toEqual(['Current checkout · main', 'Linked worktree · one · one', 'Linked worktree · two · two']);
  const place = () => result.current.gates.find(gate => gate.id === JSON.stringify(['checkout', 'at-two']))!.slot;
  const before = place();
  await wait(2 * 60_000);
  // An address stays with its ID when a later read does not reach it.
  expect(labels()).toEqual(['Current checkout · main', 'Linked worktree · renamed · one', 'Linked worktree · two · two']);
  expect(notice()).toEqual(['Some linked worktrees could not be listed.']);
  await wait(10_000);
  expect(labels()).toHaveLength(3);
  expect(notice()).toEqual(['Linked worktrees could not be read again. Showing the last list.']);
  await wait(20_000);
  // Only a complete list proves that one is gone. Its neighbour keeps its place on the shore.
  expect(labels()).toEqual(['Current checkout · main', 'Linked worktree · two · two']);
  expect(place()).toBe(before);
  await wait(2 * 60_000);
  expect(labels(), 'Nothing is kept after access ends').toEqual(['Current checkout · main']);
});

it('soon asks again for a worktree whose address was not reached', async () => {
  const { checkoutId: _checkoutId, ...missed } = tree('slow');
  const read = vi.fn<Read>().mockResolvedValueOnce(listed([tree('quick'), missed])).mockResolvedValue(listed([tree('quick'), tree('slow')]));
  const { labels, notice, wait } = open(read);
  await wait();
  expect(labels()).toEqual(['Current checkout · main', 'Linked worktree · quick · quick']);
  expect(notice()).toEqual(['Some linked worktrees could not be listed.']);
  await wait(10_000);
  expect(labels()).toHaveLength(3);
  expect(notice()).toEqual([]);
  await wait(60_000);
  expect(read).toHaveBeenCalledTimes(2);
});

it('keeps twelve checkouts on the coast and says that there are more', async () => {
  const many = Array.from({ length: 120 }, (_, i) => i < 14 ? tree('t' + i) : { id: 'id-t' + i, name: 't' + i, branch: 't' + i });
  // The surveyed checkout can itself be a linked worktree.
  const { labels, notice, wait } = open(async () => listed([{ ...tree('here'), checkoutId: 'here' }, ...many]));
  await wait();
  expect(labels()).toEqual(['Current checkout · main', ...Array.from({ length: 11 }, (_, i) => `Linked worktree · t${i} · t${i}`)]);
  expect(notice()).toEqual(['Showing 11 linked worktrees. This repository has more.']);
});

it('gives a branch that is checked out in a listed worktree one gate', async () => {
  const { result, labels, wait } = open(async () => listed([tree('lib', 'topic')]), [current, local('topic'), local('archive')]);
  await wait();
  const { unmount } = render(<>{result.current.navigation}</>);
  act(() => screen.getByRole('button', { name: 'Local branches' }).click());
  unmount();
  await wait();
  expect(labels().sort()).toEqual(['Current checkout · main', 'Linked worktree · topic · lib', 'Local branch · archive']);
});

it('keeps the list while a survey is away, and starts again for another repository', async () => {
  const read = vi.fn<Read>(async repository => listed([tree(repository)]));
  const { labels, rerender, wait } = open(read);
  await wait();
  rerender({ value: undefined });
  await wait();
  rerender({ value: { ...survey, checkoutId: 'at-repo', branch: 'repo', tips: [{ ...current, checkoutId: 'at-repo', name: 'repo' }] } });
  expect(labels()).toEqual(['Current checkout · repo']);
  expect(read).toHaveBeenCalledOnce();
  rerender({ value: { ...survey, repository: 'nested' } });
  expect(labels()).toEqual(['Current checkout · main']);
  await wait();
  expect(labels()).toEqual(['Current checkout · main', 'Linked worktree · nested · nested']);
  expect(read.mock.calls.map(([repository]) => repository)).toEqual(['repo', 'nested']);
});

it('asks for nothing when the host cannot list worktrees or the folder has no repository', async () => {
  const read = vi.fn<Read>(async () => ({ state: 'unsupported' }));
  const { notice, rerender, wait } = open(read);
  await wait(10 * 60_000);
  expect(read).toHaveBeenCalledOnce();
  expect(notice()).toEqual([]);
  const { repository: _repository, ...bare } = survey;
  rerender({ value: bare });
  await wait(10 * 60_000);
  expect(read).toHaveBeenCalledOnce();
  expect(notice()).toEqual([]);
  expect(open(undefined).notice()).toEqual([]);
});
