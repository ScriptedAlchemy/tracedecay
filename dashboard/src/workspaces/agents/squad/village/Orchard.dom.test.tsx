import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { Issue, LinkedWork, ProjectWork, PullRequest } from '../model.ts';
import { Village } from './Village.tsx';

vi.mock('./CoastalWalk.tsx', () => ({ default: () => null }));
vi.mock('./world.ts', () => ({
  mountWorld: () => ({ update: vi.fn(), close: vi.fn(), reset: vi.fn() }),
}));

afterEach(() => vi.unstubAllGlobals());

const stack = { base: 'main', partial: true, layers: [{ id: 'lower', position: 1 }, { id: 'upper', position: 3 }] };
const lower: PullRequest = {
  kind: 'pr', id: 'lower', key: '#7', title: 'Dock', scope: 'crew/mill', stack,
  linkKey: { host: 'github.com', repository: 'crew/mill', number: 7 },
  snapshot: { state: 'open', draft: false, checks: null, review: null, syncedAt: '2026-12-11T00:00:00Z' },
};
const upper: PullRequest = {
  ...lower, id: 'upper', key: '#9', title: 'Beacon', linkKey: { ...lower.linkKey!, number: 9 },
  snapshot: { ...lower.snapshot!, headBranch: 'beacon' },
};
const issue: Issue = { kind: 'issue', id: 'repair', key: '#7', title: 'Repairs', scope: 'crew/yard' };
function withoutStack({ stack: _stack, ...pull }: PullRequest) { return pull; }
const mirror: PullRequest = {
  ...withoutStack(lower), id: 'mirror', linkKey: { ...lower.linkKey!, host: 'gitlab.com' },
};

function view(work: LinkedWork[], stale = false, readChecks = vi.fn(), other?: LinkedWork[],
  { partialRoster = false, readIssues = vi.fn(), links = {} as { partialLinks?: boolean; omittedLinks?: number } } = {}) {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const actor = {
    id: 'rowan', name: 'Rowan', threadId: 'rowan', provider: 'codex', link: 'root' as const, parentId: null,
    startedAt: null, endedAt: null, status: null, work,
  };
  const actors = other ? [actor, { ...actor, id: 'ash', name: 'Ash', threadId: 'ash', work: other }] : [actor];
  return <Village selectedId={null} onSelect={vi.fn()} onUnavailable={vi.fn()} stale={stale} partialRoster={partialRoster} {...links}
    streets={[actors.map((actor, place) => ({ actor, place, requests: 0, active: [] }))]} discriminators={new Map()} omissions="0 omitted"
    projectWork={{ readIssues, readChecks, linkedHere: ['lower', 'upper'] }} />;
}

it('returns through the exact layer and linked issue controls after a roster update', async () => {
  const user = userEvent.setup();
  const { rerender } = render(view([lower, upper, issue, mirror]));
  await user.click(screen.getByText('Explore'));
  const select = screen.getByLabelText('Visit issue or pull request');
  await user.selectOptions(select, 'lower');
  expect(screen.getByText('github.com/crew/mill · PR #7')).toBeTruthy();
  const layers = () => within(screen.getByRole('group', { name: 'Stack layers' }));
  const beacon = () => layers().getByRole('button', { name: '3 · PR #9' });
  beacon().focus();
  await user.keyboard('{Enter}');
  expect(screen.getByText('Beacon')).toBeTruthy();
  await user.click(screen.getByText(/Also linked in these threads/));
  const link = () => screen.getByRole('button', { name: 'Issue #7 · crew/yard' });
  link().focus();
  await user.keyboard('{Enter}');
  expect(screen.getByText('Repairs')).toBeTruthy();
  rerender(view([mirror, issue, upper, lower]));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: /Back to PR #9/ }));
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(link());
  expect(screen.getByText('Beacon')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: /Back to PR #7/ }));
  expect(document.activeElement).toBe(beacon());
  await user.click(screen.getByText('Explore'));
  expect((screen.getByLabelText('Visit issue or pull request') as HTMLSelectElement).value).toBe('lower');
});

it('identifies same-number PRs by host and retains known refs across gaps without admitting stale reads', async () => {
  const user = userEvent.setup();
  const readChecks = vi.fn(async () => ({ state: 'unavailable' as const }));
  const { rerender } = render(view([lower, mirror, upper], false, readChecks));
  await user.click(screen.getByText('Explore'));
  const select = screen.getByLabelText('Visit issue or pull request');
  await user.selectOptions(select, screen.getByRole('option', { name: /gitlab.com/ }));
  expect(screen.queryByText('Inspect checks')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Stack layers' })).toBeNull();
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), 'upper');
  expect(screen.getByText('beacon')).toBeTruthy();
  expect(screen.getByText(/base unavailable/i)).toBeTruthy();
  expect(readChecks).not.toHaveBeenCalled();
  await user.click(screen.getByText('Inspect checks'));
  expect(readChecks).toHaveBeenCalledExactlyOnceWith(upper, expect.any(AbortSignal));
  expect(screen.getByText('Checks unavailable')).toBeTruthy();
  rerender(view([mirror, lower, upper], true, readChecks));
  expect(screen.queryByText('Inspect checks')).toBeNull();
  expect(screen.getByText(/As last saved · Out of date/)).toBeTruthy();
  await user.click(screen.getByText('Explore'));
  expect((screen.getByText('Explore open issues') as HTMLButtonElement).disabled).toBe(true);
  expect(readChecks).toHaveBeenCalledOnce();
});

it('keeps the provider’s check target distinct from the PR head across provider refreshes', async () => {
  const user = userEvent.setup();
  const headSha = 'a'.repeat(40);
  const checked = 'a'.repeat(39) + 'b';
  const report = {
    state: 'observed', headSha, checksBase: null, pullRequestState: 'open', detailObservedAt: 1000, observedAt: 2000,
    parts: [{ part: 'detail', state: 'observed', observedAt: 1000 }, { part: 'checks', state: 'observed', observedAt: 2000 }],
    activity: null, checksHidden: false, counts: [{ status: 'success', count: 1 }], attention: [], approvals: null, incomplete: false,
  } as const;
  const readChecks = vi.fn<NonNullable<ProjectWork['readChecks']>>()
    .mockResolvedValueOnce({ ...report, checksCommit: headSha, checksBase: 'b'.repeat(40), checksMatchHead: 'same' })
    .mockResolvedValueOnce({ ...report, checksCommit: checked, checksMatchHead: 'different', incomplete: true })
    .mockResolvedValueOnce({ ...report, checksCommit: null, checksMatchHead: 'unknown' })
    .mockResolvedValueOnce({
      ...report, headSha: null, detailObservedAt: null, checksCommit: checked, checksMatchHead: 'unknown',
      parts: [{ part: 'detail', state: 'unavailable', observedAt: null }, { part: 'checks', state: 'observed', observedAt: 2000 }],
      incomplete: true,
    })
    .mockResolvedValueOnce({
      ...report, pullRequestState: null, headSha: null, detailObservedAt: null, observedAt: null,
      checksCommit: null, checksMatchHead: 'unknown', counts: [], incomplete: true,
      parts: [
        { part: 'detail', state: 'unavailable', observedAt: null },
        { part: 'activity', state: 'observed', observedAt: 3000 },
        { part: 'checks', state: 'unavailable', observedAt: null },
      ],
      activity: {
        commentsShown: 0, commentCount: 2, commentsTruncated: true, reviewThreadsTruncated: null,
        commitCount: 9, commits: Array(8).fill(checked),
      },
    });
  render(view([lower, upper], false, readChecks));
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), lower.id);
  expect(readChecks).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Inspect checks' }));
  expect(screen.getByText(`Check target ${headSha} · matches PR head`, { exact: false })).toBeTruthy();
  expect(screen.getByText(`Base at observation ${'b'.repeat(40)}`, { exact: false })).toBeTruthy();
  expect(screen.getByText(/CI checkout unverified/)).toBeTruthy();
  expect(screen.queryByText(/Check target unknown/)).toBeNull();
  expect(screen.queryByText(/not the current PR head/i)).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Refresh checks' }));
  expect(screen.getByText(`PR head ${headSha}`, { exact: false })).toBeTruthy();
  expect(screen.getByText(`Check target ${checked}`, { exact: false })).toBeTruthy();
  expect(screen.getByText(/not the current PR head/i)).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'Refresh checks' }));
  expect(screen.getByText(`PR head ${headSha}`, { exact: false })).toBeTruthy();
  expect(screen.getByText(/Check target unknown/)).toBeTruthy();
  expect(screen.getByText(/Base at observation unknown/)).toBeTruthy();
  expect(screen.queryByText(/Base at observation [0-9a-f]{40}/i)).toBeNull();
  expect(screen.queryByText(/Check target [0-9a-f]{40}/i)).toBeNull();
  expect(screen.queryByText(/not the current PR head|matches PR head/i)).toBeNull();

  await user.click(screen.getByRole('button', { name: 'Refresh checks' }));
  expect(screen.getByText(/PR head unknown/)).toBeTruthy();
  expect(screen.getByText(`Check target ${checked}`, { exact: false })).toBeTruthy();
  expect(screen.queryByText(/not the current PR head|matches PR head/i)).toBeNull();
  expect(readChecks).toHaveBeenCalledTimes(4);

  await user.click(screen.getByRole('button', { name: 'Refresh checks' }));
  expect(screen.getByText(/PR state unknown · Checks unavailable/)).toBeTruthy();
  expect(screen.getByText('Activity observed ' + new Date(3000).toLocaleString(), { exact: false })).toBeTruthy();
  expect(screen.getByText(/Comments truncated/)).toBeTruthy();
  expect(screen.getByText(/8 of 9 commit IDs included/)).toBeTruthy();
  expect(screen.queryByText(/1 success|Check target [0-9a-f]{40}/)).toBeNull();
});

it('restores focus to the current layer when a refresh removes the original route', async () => {
  const user = userEvent.setup();
  const { rerender } = render(view([lower, upper]));
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), lower.id);
  await user.click(screen.getByRole('button', { name: '3 · PR #9' }));
  const changed = { ...lower, stack: { ...stack, layers: [{ id: lower.id, position: 1 }] } };
  rerender(view([changed, withoutStack(upper)]));
  await user.click(screen.getByRole('button', { name: /Back to PR #7/ }));
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '1 · PR #7' }));
  expect(screen.queryByRole('button', { name: '3 · PR #9' })).toBeNull();
});

it('keeps the native stack on equally fresh thread links until a newer snapshot supersedes it', async () => {
  const user = userEvent.setup();
  const plain = withoutStack(lower);
  const { rerender } = render(view([lower, upper], false, undefined, [plain]));
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), lower.id);
  const layer = () => screen.queryByRole('button', { name: '3 · PR #9' });
  expect(layer()).toBeTruthy();
  rerender(view([plain], false, undefined, [lower, upper]));
  expect(layer()).toBeTruthy();
  const fresh = { ...plain, snapshot: { ...plain.snapshot!, syncedAt: '2026-12-12T00:00:00Z' } };
  rerender(view([lower, upper], false, undefined, [fresh]));
  expect(layer()).toBeNull();
});

it('marks unavailable native positions when the visible work set loses a layer', async () => {
  const user = userEvent.setup();
  const complete = { ...lower, stack: { ...stack, partial: false, layers: [
    { id: lower.id, position: 1 }, { id: upper.id, position: 2 },
  ] } };
  const { rerender } = render(view([complete, upper, mirror]));
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), lower.id);
  const layers = () => within(screen.getByRole('group', { name: 'Stack layers' }));
  expect(layers().getByText('2 · PR #9')).toBeTruthy();
  rerender(view([complete, mirror]));
  expect(layers().getByText('Layer 2 unavailable')).toBeTruthy();
  expect(screen.getByText(/bottom to top · partial/)).toBeTruthy();
  expect(layers().getAllByRole('button')).toHaveLength(1);
  rerender(view([lower, upper, mirror]));
  expect(layers().getByText('Layer 2 unavailable')).toBeTruthy();
  expect(layers().getByText('3 · PR #9')).toBeTruthy();
  expect(layers().getAllByRole('button')).toHaveLength(2);
  await user.click(screen.getByText(/Also linked in these threads/));
  await user.click(screen.getByRole('button', { name: 'PR #7 · gitlab.com/crew/mill' }));
  expect(screen.queryByRole('group', { name: 'Stack layers' })).toBeNull();
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'PR #7 · gitlab.com/crew/mill' }));
});

it('says why each stack position is closed, above the last open layer too', async () => {
  const user = userEvent.setup();
  const gaps = [
    { first: 2, last: 2, reason: 'dismissed' as const }, { first: 4, last: 5, reason: 'unlinked' as const },
    { first: 6, last: 6, reason: 'unverified' as const }, { first: 7, last: 9, reason: 'omitted' as const },
    { first: 10, last: 10, reason: 'trimmed' as const },
  ];
  render(view([{ ...lower, stack: { ...stack, gaps } }, upper]));
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), lower.id);
  const layers = screen.getByRole('group', { name: 'Stack layers' });
  expect(Array.from(layers.children, row => row.textContent)).toEqual([
    '1 · PR #7', 'Layer 2 dismissed in this thread', '3 · PR #9', 'Layers 4–5 not linked in this thread',
    'Layer 6 unverified', 'Layers 7–9 not shown here', 'Layer 10 not loaded',
  ]);
  expect(within(layers).getAllByRole('button')).toHaveLength(2);
});

it('reports missing links apart from missing agents', async () => {
  const user = userEvent.setup();
  const readIssues = vi.fn(async () => ({ issues: [issue], partial: false, observedAt: '2026-12-11T00:00:00Z' }));
  const roster = { partialRoster: true, readIssues };
  const { rerender } = render(view([lower], false, undefined, undefined, { readIssues }));
  await user.click(screen.getByText('Explore'));
  expect(screen.getByText('1 linked PR in loaded threads')).toBeTruthy();
  await user.click(screen.getByText('Explore open issues'));
  expect(screen.getByText(/No agent here is linked to it/)).toBeTruthy();
  rerender(view([lower], false, undefined, undefined, { ...roster, links: { partialLinks: false } }));
  expect(screen.getByText(/No agent among those loaded is linked to it/)).toBeTruthy();
  await user.click(screen.getByText('Explore'));
  expect(screen.getByText('1 linked PR in loaded threads')).toBeTruthy();
  await user.click(screen.getByText('Close Explore'));
  rerender(view([lower], false, undefined, undefined, { ...roster, links: { partialLinks: true, omittedLinks: 3 } }));
  expect(screen.getByText(/No agent among those loaded is linked to it/)).toBeTruthy();
  await user.click(screen.getByText('Explore'));
  expect(screen.getByText('1 linked PR in loaded threads · Some links may be missing · 3 links omitted from these threads')).toBeTruthy();
  expect(readIssues).toHaveBeenCalledOnce();
});

it('withdraws a missing selection until its exact link returns in a partial roster', async () => {
  const user = userEvent.setup();
  const readChecks = vi.fn();
  const { rerender } = render(view([lower, mirror], false, readChecks));
  await user.click(screen.getByText('Explore'));
  await user.selectOptions(screen.getByLabelText('Visit issue or pull request'), lower.id);
  const selection = () => screen.queryByRole('heading', { name: 'github.com/crew/mill · PR #7' });
  expect(selection()).toBeTruthy();
  rerender(view([mirror], false, readChecks, undefined, { partialRoster: true }));
  expect(selection()).toBeNull();
  expect(screen.queryByText('Inspect checks')).toBeNull();
  await user.click(screen.getByText('Explore'));
  expect(screen.getByText('1 linked PR in loaded threads · Some links may be missing')).toBeTruthy();
  await user.click(screen.getByText('Close Explore'));
  rerender(view([mirror, lower], false, readChecks));
  expect(selection()).toBeTruthy();
  rerender(view([mirror], false, readChecks));
  rerender(view([mirror, lower], false, readChecks));
  expect(selection()).toBeNull();
  expect(readChecks).not.toHaveBeenCalled();
});

it('keeps the issue selection through a partial empty page and clears it on a complete empty page', async () => {
  const user = userEvent.setup();
  const page = { issues: [issue], partial: false, observedAt: '2026-12-11T00:00:00Z' };
  const readIssues = vi.fn()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, issues: [], partial: true })
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, issues: [] })
    .mockResolvedValueOnce(page);
  render(view([], false, undefined, undefined, { readIssues }));
  const refresh = async (first = false) => {
    await user.click(screen.getByText('Explore'));
    expect(screen.getByText('0 linked PRs in loaded threads')).toBeTruthy();
    await user.click(screen.getByText(first ? 'Explore open issues' : 'Refresh issues'));
  };
  await refresh(true);
  expect(screen.getByText('Repairs')).toBeTruthy();
  await refresh();
  expect(screen.queryByText('Repairs')).toBeNull();
  await refresh();
  expect(screen.getByText('Repairs')).toBeTruthy();
  await refresh();
  await refresh();
  expect(screen.queryByText('Repairs')).toBeNull();
  expect(readIssues).toHaveBeenCalledTimes(5);
});
