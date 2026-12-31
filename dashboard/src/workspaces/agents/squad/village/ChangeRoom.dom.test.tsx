import { createPortal } from 'react-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BoatReport, FileChange, PlaceQuery, PullRequest, PlaceResult, ProjectWork } from '../model.ts';
import type { InteriorView, Program } from './program.ts';
import type { ChangeWitness } from './ChangeRoom.tsx';
import { Symbols, type SymbolTrip } from './Symbols.tsx';

const address = { checkoutId: 'here', head: 'd'.repeat(40) };
const path = 'src/a.ts', digest = 'a'.repeat(64), callerDigest = 'b'.repeat(64);
const definition = (id: string, name: string, line: number) => ({ id, name, owner: '', kind: 'function', line, endLine: line + 2,
  exported: true, limitations: [], blocks: [{ id: id + '-entry', exits: [], operations: [
    { id: id + '-return', kind: 'return' as const, line: line + 1, endLine: line + 1, text: 'return' }] }] });
const program: Program = { format: 'bramblewick.program/1', analyzer: 'test', configuration: 'test', revision: address.head,
  dirty: true, limitations: [], files: [{ path, digest, status: 'analyzed', limitations: [], diagnostics: [],
    definitions: [definition('edited', 'edited', 5), definition('other', 'other', 20)] }] };
const side = { path, blob: '2'.repeat(40), size: 90, digest };
const change: FileChange = {
  ...address, state: 'change', path, revision: '1'.repeat(64), comparison: 'working', dirty: true, conflict: false,
  before: { ...side, blob: '1'.repeat(40) }, after: side, commit: { oid: 'c'.repeat(40), parent: null, at: 1 }, committed: false,
  base: null, checkpoint: null, shape: 'text', added: 2, removed: 1, endings: false, total: 5, hunks: 2, offset: 0, next: null,
  rows: [
    { hunk: 0, kind: ' ', old: 5, new: 5, text: 'export function edited() {' },
    { hunk: 0, kind: '-', old: 6, text: '  return secretBefore;' }, { hunk: 0, kind: '+', new: 6, text: '  return secretAfter;' },
    { hunk: 1, kind: ' ', old: 20, new: 20, text: 'export function other() {' }, { hunk: 1, kind: '+', new: 21, text: '  return 3;' },
  ],
  declarations: [
    { change: 'changed', name: 'edited', owner: '', kind: 'function', line: 5, endLine: 7, added: 1, removed: 1 },
    { change: 'changed', name: 'other', owner: '', kind: 'function', line: 20, endLine: 22, added: 1, removed: 0 },
  ], declarationsOmitted: 0, outside: { added: 0, removed: 0 },
};
function page(): PlaceResult {
  const bytes = Buffer.from(JSON.stringify(program));
  return { ...address, state: 'page', gzip: false, data: bytes.toString('base64'), offset: 0, next: null,
    generation: createHash('sha256').update(bytes).digest('hex') };
}
function reader(answer: (query: { known?: string }) => PlaceResult | Promise<PlaceResult>) {
  return vi.fn(async (query: PlaceQuery): Promise<PlaceResult> => {
    if ('change' in query) return answer('known' in query ? query : {});
    if ('proposal' in query) return { ...address, state: 'proposal', path, proposal: query.proposal, touches: true };
    if ('reach' in query) return { ...address, state: 'reach', path, digest, symbol: query.reach, selection: 'symbol', limited: false,
      callers: [{ path: 'src/use.ts', name: 'user', line: 2, digest: callerDigest }, { path, name: 'other', line: 20, digest }], tests: [] };
    if ('search' in query) return { ...address, state: 'search', next: null, limitations: [],
      hits: [{ path: 'src/use.ts', digest: 'c'.repeat(64), id: 'stale', owner: '', name: 'user', kind: 'function', line: 2 },
        { path: 'src/use.ts', digest: callerDigest, id: 'user-id', owner: '', name: 'user', kind: 'function', line: 2 }] };
    return page();
  });
}
// Digests resolve on the real event loop, apart from the page's timers.
const tick = () => act(async () => { await new Promise(resolve => setImmediate(resolve)); });
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };
async function until(found: () => unknown) {
  // A busy worker can run hundreds of immediates before the index digest completes.
  await vi.waitUntil(async () => {
    await tick();
    return found();
  });
}
const recheck = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(4100); }); await settle(); };
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const unchanged: PlaceResult = { ...address, state: 'unchanged', path, revision: change.revision, checkpoint: null };

type Extra = { travel?: (trip: SymbolTrip) => void; arrival?: SymbolTrip; seen?: Partial<ChangeWitness> };
function view(readPlaces: ProjectWork['readPlaces'], show: (view?: InteriorView) => void, { seen, ...extra }: Extra = {}) {
  return <div className="td-walk" tabIndex={0}>
    <Symbols path={path} revision={address.head} checkoutId="here" show={show} readPlaces={readPlaces} {...extra}
      witness={() => ({ attempts: [], running: [], testRuns: 0, pulls: [], ...seen })} />
  </div>;
}
async function openChange(readPlaces: ProjectWork['readPlaces'], extra?: Extra) {
  const show = vi.fn<(view?: InteriorView) => void>();
  const world = render(view(readPlaces, show, extra));
  fireEvent.click(button('Enter building'));
  await until(() => screen.queryByRole('button', { name: 'See what changed' }));
  fireEvent.click(button('See what changed'));
  await settle();
  const board = () => { const last = show.mock.lastCall?.[0]; return last && 'file' in last ? last.board : undefined; };
  return { world, show, board };
}
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

it('pins up one change, steps before and after, and returns to the rooms', async () => {
  const { board, show } = await openChange(reader(query => query.known ? unchanged : change));
  const lines = () => screen.getByRole('list', { name: /this change|Changed lines/ }).textContent;
  expect(lines()).toContain('secretBefore');
  expect(lines()).toContain('secretAfter');
  expect(board()?.rows.map(row => row.kind)).toEqual([' ', '-', '+']);
  fireEvent.click(button('Before'));
  expect(lines()).not.toContain('secretAfter');
  fireEvent.click(button('After'));
  expect(lines()).not.toContain('secretBefore');
  fireEvent.click(button('Next change'));
  expect(lines()).toContain('return 3');
  expect(board()?.page).toBe('2 of 2');
  fireEvent.click(button(/^Changed edited/));
  expect(board()?.page).toBe('1 of 2');
  await settle();
  const draws = show.mock.calls.length;
  await recheck();
  await recheck();
  expect(show.mock.calls.length).toBe(draws);
  fireEvent.keyDown(screen.getByRole('region', { name: 'Symbol directory' }), { key: 'Escape' });
  expect(board()).toBeUndefined();
  expect(button(/^edited src\/a/)).toBeTruthy();
});

it('keeps the lines steady when the file changes underneath, then shows the new change on request', async () => {
  let current = change;
  const read = reader(query => query.known === current.revision ? unchanged : current);
  await openChange(read);
  await recheck();
  expect(screen.queryByText(/changed while it was open/)).toBeNull();
  current = { ...change, revision: '9'.repeat(64), rows: [{ hunk: 0, kind: '+', new: 1, text: 'newest line' }], hunks: 1 };
  await recheck();
  expect(screen.getByText(/changed while it was open/)).toBeTruthy();
  expect(screen.getByText(/secretAfter/)).toBeTruthy();
  const applied = screen.getByText('Applied to the working tree').closest('div')!;
  expect(applied.dataset.standing).toBe('unknown');
  fireEvent.click(button('Show the current change'));
  await settle();
  expect(screen.getByText('newest line')).toBeTruthy();
  expect(document.body.textContent).not.toContain('secret');
});

it('refreshes checkpoint evidence while keeping the same lines open', async () => {
  const checkpoint = { observationId: 'a'.repeat(64), capturedAt: '2026-12-27T00:00:00Z' };
  let answer = unchanged;
  await openChange(reader(query => query.known ? answer : change));
  expect(screen.queryByText('A T3 checkpoint saved these bytes.')).toBeNull();
  answer = { ...unchanged, checkpoint };
  await recheck();
  expect(screen.getByText('A T3 checkpoint saved these bytes.')).toBeTruthy();
  answer = unchanged;
  await recheck();
  expect(screen.queryByText('A T3 checkpoint saved these bytes.')).toBeNull();
  expect(screen.getByText(/secretAfter/)).toBeTruthy();
  expect(screen.queryByText(/changed while it was open/)).toBeNull();
});

it('clears every line when access ends, whether the reader is refused or withdrawn', async () => {
  for (const end of ['refused', 'thrown', 'withdrawn'] as const) {
    let ended = false;
    const read = reader(query => {
      if (ended && end === 'thrown') throw new Error('forbidden');
      return ended ? { state: 'unavailable' } : query.known ? unchanged : change;
    });
    const { world, show, board } = await openChange(read);
    expect(document.body.textContent).toContain('secretAfter');
    ended = true;
    if (end === 'withdrawn') world.rerender(view(undefined, show));
    else await recheck();
    await settle();
    expect(document.body.textContent).not.toContain('secret');
    expect(board()).toBeUndefined();
    world.unmount();
  }
});

it('tolerates one slow recheck and never shows lines to a viewer without access', async () => {
  let slow = 0;
  const { world } = await openChange(reader(query => query.known ? slow++ ? { state: 'unavailable', cause: 'timeout' } : unchanged : change));
  await recheck();
  await recheck();
  expect(document.body.textContent).toContain('secretAfter');
  await recheck();
  expect(document.body.textContent).not.toContain('secret');
  world.unmount();
  await openChange(reader(() => ({ state: 'unavailable' })));
  expect(screen.getByRole('alert').textContent).toContain('could not be read');
  expect(screen.queryByRole('list', { name: 'Changed lines' })).toBeNull();
});

it('walks to a caller of the exact bytes and comes back to the same change', async () => {
  const travel = vi.fn<(trip: SymbolTrip) => void>();
  const read = reader(query => query.known ? unchanged : change);
  const { world } = await openChange(read, { travel });
  fireEvent.click(button(/^Changed edited/));
  fireEvent.click(button('Callers and tests of edited'));
  await settle();
  fireEvent.click(button(/^Walk to user/));
  await settle();
  const trip = travel.mock.calls[0]![0];
  expect(trip).toMatchObject({ id: 'user-id', path: 'src/use.ts', digest: callerDigest, ...address,
    back: [{ path, digest, definition: 'edited', change: { focus: { name: 'edited', owner: '' }, hunk: 0, side: 'both' } }] });
  world.unmount();
  const back = trip.back[0]!;
  render(view(read, vi.fn(), { travel, arrival: { ...back, back: [] } }));
  await until(() => screen.queryByRole('button', { name: /^Changed edited/ }));
  const directory = screen.getByRole('region', { name: 'Symbol directory' });
  expect(directory.dataset.interior).toBe('change');
  expect(within(directory).getByRole('button', { name: /^Changed edited/ }).getAttribute('aria-pressed')).toBe('true');
});

it('keeps callers and tests with the declaration that requested them', async () => {
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const read = reader(query => query.known ? unchanged : change);
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async query => {
    if ('reach' in query && query.reach === 'edited') await delayed;
    return read(query);
  });
  await openChange(readPlaces);
  fireEvent.click(button(/^Changed edited/));
  fireEvent.click(button('Callers and tests of edited'));
  expect(readPlaces.mock.lastCall?.[0]).toMatchObject({ reach: 'edited' });

  fireEvent.click(button(/^Changed other/));
  await act(async () => release());
  const other = within(screen.getByRole('region', { name: 'Follow other' }));
  expect(other.queryByText('Callers')).toBeNull();
  expect(other.queryByText('Tests')).toBeNull();
  expect(readPlaces.mock.lastCall?.[1].aborted).toBe(true);
  expect(other.getByRole<HTMLButtonElement>('button', { name: 'Callers and tests of other' }).disabled).toBe(false);
});

it('keeps the way back when a caller is reached by its search address', async () => {
  const travel = vi.fn<(trip: SymbolTrip) => void>();
  const bench = { ...address, path: 'src/changed.ts', digest: callerDigest, definition: 'edited', analyzer: 'test',
    configuration: 'test', change: { focus: { name: 'edited', owner: '' } } };
  const hit = { ...address, path, digest, id: 'other', owner: '', name: 'other', kind: 'function', line: 20 };
  render(view(reader(() => change), vi.fn(), { travel, arrival: { ...hit, back: [bench] } }));
  await until(() => screen.queryByRole('button', { name: 'Back' }));
  fireEvent.click(button('Back'));
  expect(travel).toHaveBeenCalledWith({ ...bench, back: [] });
});

it('says why a binary file has no lines', async () => {
  const { board } = await openChange(reader(() => ({ ...change, shape: 'binary', rows: [], hunks: 0, total: 0, added: null, removed: null, declarations: null, outside: null })));
  expect(screen.getByText(/Binary file/)).toBeTruthy();
  expect(board()?.notice).toBe('Binary file');
});

const standing = (title: string) => screen.getByText(title).closest('div')!.dataset.standing;
const looking = () => ({ side: document.querySelector('[aria-label="Side"] [aria-pressed="true"]')?.textContent,
  hunk: document.querySelector('.td-change-steps span')?.textContent,
  chosen: document.querySelector('[aria-label="Changed declarations"] [aria-pressed="true"]')?.firstChild?.textContent + ' ' +
    document.querySelector('[aria-label="Changed declarations"] [aria-pressed="true"]')?.childNodes[2]?.textContent });

it('returns to the same change after its room or a caller in the same file', async () => {
  await openChange(reader(query => query.known ? unchanged : change));
  fireEvent.click(button(/^Changed edited/));
  fireEvent.click(button('Next change'));
  fireEvent.click(button('After'));
  const before = looking();
  expect(before).toEqual({ side: 'After', hunk: '2 of 2', chosen: 'Changed edited' });
  fireEvent.click(button('Enter edited'));
  await settle();
  expect(screen.queryByText('What changed')).toBeNull();
  fireEvent.click(button('Back'));
  await until(() => screen.queryByText('What changed') && document.querySelector('.td-change-steps'));
  expect(looking()).toEqual(before);

  fireEvent.click(button('Callers and tests of edited'));
  await settle();
  fireEvent.click(button(/^Open other/));
  await settle();
  expect(screen.queryByText('What changed')).toBeNull();
  fireEvent.click(button('Back'));
  await until(() => document.querySelector('.td-change-steps'));
  expect(looking()).toEqual(before);
});

it('returns from another building to the same side and hunk, and to the current lines after an edit', async () => {
  const travel = vi.fn<(trip: SymbolTrip) => void>();
  const read = reader(query => query.known ? unchanged : change);
  const { world } = await openChange(read, { travel });
  fireEvent.click(button(/^Changed edited/));
  fireEvent.click(button('Next change'));
  fireEvent.click(button('Before'));
  const before = looking();
  fireEvent.click(button('Callers and tests of edited'));
  await settle();
  fireEvent.click(button(/^Walk to user/));
  await settle();
  const back = { ...travel.mock.calls[0]![0].back[0]!, back: [] };
  world.unmount();
  const same = render(view(read, vi.fn(), { travel, arrival: back }));
  await until(() => document.querySelector('.td-change-steps'));
  expect(looking()).toEqual(before);
  expect(screen.queryByText(/while you were away/)).toBeNull();
  same.unmount();
  // The file no longer has the bytes that the reader left.
  const strict = vi.fn(async (query: PlaceQuery): Promise<PlaceResult> =>
    'digest' in query && query.digest && query.digest !== digest ? { state: 'stale' } : read(query));
  render(view(strict, vi.fn(), { travel, arrival: { ...back, digest: 'e'.repeat(64) } }));
  await until(() => document.querySelector('.td-change-steps'));
  expect(looking().chosen).toBe('Changed edited');
  expect(screen.getByText(/while you were away/)).toBeTruthy();
});

const hosted: FileChange = { ...change, comparison: 'commit', dirty: false, committed: true };
const pull = (key: string): PullRequest => ({ kind: 'pr', id: key, scope: 'x/y', key, title: null, snapshot: null });
const checked = (status: string): BoatReport => ({ state: 'observed', headSha: address.head, checksCommit: address.head, checksBase: null,
  checksMatchHead: 'same', detailObservedAt: 1, parts: [], activity: null, observedAt: 1, pullRequestState: 'open',
  counts: [{ status, count: 1 }], checksHidden: false, attention: [], approvals: null, incomplete: false });

it('reads checks again while the change stays open', async () => {
  let answer = () => checked('success');
  await openChange(reader(query => query.known ? unchanged : hosted), { seen: { pulls: [pull('#8')], readChecks: async () => answer() } });
  await settle();
  expect(standing('Verified by a check')).toBe('yes');
  expect(standing('Attempted or proposed')).toBe('yes');
  const later = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(10_100); }); await settle(); };
  answer = () => checked('failure');
  await later();
  expect(standing('Verified by a check')).toBe('no');
  // A check that can no longer be read is not the last answer it gave.
  answer = () => checked('success');
  await later();
  expect(standing('Verified by a check')).toBe('yes');
  answer = () => { throw new Error('offline'); };
  await later();
  expect(standing('Verified by a check')).toBe('unknown');
});

it('clears the lines when access ends after an edit, and on a hidden page', async () => {
  for (const hide of [false, true]) {
    let ended = false;
    const { world } = await openChange(reader(query => ended ? { state: 'unavailable' }
      : query.known && !hide ? { ...change, revision: '9'.repeat(64) } : query.known ? unchanged : change));
    await recheck();
    expect(!!screen.queryByText(/changed while it was open/)).toBe(!hide);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(hide);
    if (hide) document.dispatchEvent(new Event('visibilitychange'));
    ended = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
    await settle();
    expect(document.body.textContent).not.toContain('secret');
    hidden.mockRestore();
    world.unmount();
  }
});

it('shows each pull request as it is read, and claims no pass while another is still being read', async () => {
  let finish: (value: BoatReport) => void = () => {};
  const slow = new Promise<BoatReport>(resolve => { finish = resolve; });
  await openChange(reader(query => query.known ? unchanged : hosted), { seen: { pulls: [pull('#7'), pull('#8')],
    readChecks: item => item.key === '#7' ? Promise.resolve(checked('success')) : slow } });
  await until(() => screen.queryByText(/#7: checks passed/));
  expect(screen.getByText('#8: checks are being read.')).toBeTruthy();
  expect(standing('Verified by a check')).toBe('unknown');
  finish(checked('failure'));
  await settle();
  expect(standing('Verified by a check')).toBe('no');
});

const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); await settle(); };
async function turnPage(hidden: boolean) {
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
}
afterEach(() => { vi.restoreAllMocks(); });

it('reads each pull request on its own time, so a slow one hides no failure', async () => {
  let first = 'success', slow = false;
  await openChange(reader(query => query.known ? unchanged : hosted), { seen: { pulls: [pull('#7'), pull('#8')],
    readChecks: item => item.key === '#7' ? Promise.resolve(checked(first)) : slow ? new Promise(() => {}) : Promise.resolve(checked('success')) } });
  await settle();
  expect(standing('Verified by a check')).toBe('yes');
  slow = true;
  await wait(10_100);
  first = 'failure';
  await wait(10_100);
  expect(standing('Verified by a check')).toBe('no');
});

it('shares a read that is still running when the page is shown again and again', async () => {
  let open = 0, most = 0, calls = 0;
  let finish: () => void = () => {};
  await openChange(reader(query => query.known ? unchanged : hosted), { seen: { pulls: [pull('#7')], readChecks: async () => {
    calls++;
    most = Math.max(most, ++open);
    await new Promise<void>(resolve => { finish = resolve; });
    open--;
    return checked('success');
  } } });
  for (let i = 0; i < 6; i++) for (const hidden of [true, false]) await turnPage(hidden);
  await settle();
  expect([calls, most]).toEqual([1, 1]);
  // Results from before the page was hidden do not count until they are read again.
  finish();
  await settle();
  expect([calls, most, standing('Verified by a check')]).toEqual([2, 1, 'unknown']);
  finish();
  await settle();
  expect(standing('Verified by a check')).toBe('yes');
  await turnPage(true);
  await turnPage(false);
  await settle();
  expect([calls, standing('Verified by a check')]).toEqual([3, 'unknown']);
});

it('veils a change in a portal until its own document confirms access again', async () => {
  const frame = document.body.appendChild(document.createElement('iframe'));
  const doc = frame.contentDocument!;
  const hidden = vi.spyOn(doc, 'hidden', 'get').mockReturnValue(false);
  const page = within(doc.body);
  let denied = false;
  const read = reader(query => denied ? { state: 'unavailable' } : query.known ? unchanged : change);
  const world = render(createPortal(view(read, vi.fn()), doc.body));
  try {
    fireEvent.click(page.getByRole('button', { name: 'Enter building' }));
    await until(() => page.queryByRole('button', { name: 'See what changed' }));
    fireEvent.click(page.getByRole('button', { name: 'See what changed' }));
    await settle();
    const lines = page.getByText(/secretAfter/);
    await turnPage(true);
    expect(frame.contentWindow!.getComputedStyle(lines).visibility).toBe('visible');
    const visibility = async (value: boolean) => {
      hidden.mockReturnValue(value);
      await act(async () => { doc.dispatchEvent(new Event('visibilitychange')); });
    };
    await visibility(true);
    expect(frame.contentWindow!.getComputedStyle(lines).visibility).toBe('hidden');
    denied = true;
    await visibility(false);
    expect(page.queryByText(/secretAfter/)).toBeNull();
    world.unmount();
    const calls = read.mock.calls.length;
    await visibility(false);
    expect(read).toHaveBeenCalledTimes(calls);
  } finally {
    frame.remove();
  }
});

it('shows no line on a page shown again until access is confirmed', async () => {
  let ended = false;
  let answer: (() => void) | undefined;
  let hold = false;
  const { board } = await openChange(reader(query => {
    const now = (): PlaceResult => ended ? { state: 'unavailable' } : query.known ? unchanged : change;
    return hold ? new Promise(resolve => { answer = () => resolve(now()); }) : now();
  }));
  const readable = () => {
    const lines = screen.queryByText(/secretAfter/);
    return !!lines && getComputedStyle(lines).visibility !== 'hidden';
  };
  expect([readable(), !!board()]).toEqual([true, true]);
  hold = true;
  await turnPage(true);
  expect([readable(), board()]).toEqual([false, undefined]);
  await turnPage(false);
  await settle();
  expect([readable(), board()]).toEqual([false, undefined]);
  await act(async () => { answer!(); });
  await settle();
  expect([readable(), !!board()]).toEqual([true, true]);
  // An answer that was asked for before the page was hidden does not count.
  await wait(4100);
  const early = answer!;
  await turnPage(true);
  await turnPage(false);
  await act(async () => { early(); });
  await settle();
  expect(readable()).toBe(false);
  ended = true;
  await act(async () => { answer!(); });
  await settle();
  expect(document.body.textContent).not.toContain('secret');
});

it.each(['access ended', 'the comparison changed'] as const)('drops a page of lines that arrives after %s', async then => {
  const last: FileChange = { ...change, revision: '7'.repeat(64), comparison: 'commit', hunks: 1,
    rows: [{ hunk: 0, kind: '+', new: 1, text: 'committed line' }] };
  let ended = false;
  let arrive: (() => void) | undefined;
  const first: FileChange = { ...change, hunks: 1, next: 3, rows: change.rows.slice(0, 3) };
  const base = reader(query => ended ? { state: 'unavailable' } : query.known ? unchanged : first);
  const { board } = await openChange(async query => {
    if ('change' in query && 'offset' in query) return new Promise<PlaceResult>(resolve => {
      arrive = () => resolve({ ...first, offset: 3, next: null, rows: [{ hunk: 0, kind: '+', new: 7, text: 'secretLater' }] });
    });
    if ('change' in query && query.against === 'commit') return 'known' in query ? { ...unchanged, revision: last.revision } as PlaceResult : last;
    return base(query);
  });
  fireEvent.click(button('More lines'));
  await settle();
  if (then === 'access ended') {
    ended = true;
    await recheck();
  } else {
    fireEvent.click(button('Last commit'));
    await settle();
  }
  expect(document.body.textContent).not.toContain('secret');
  await act(async () => { arrive!(); });
  await settle();
  expect(document.body.textContent).not.toContain('secret');
  expect(board()?.rows.map(row => row.text)).toEqual(then === 'access ended' ? undefined : ['committed line']);
  expect(screen.queryByText(/Checking…|Comparing the file…/)).toBeNull();
});
