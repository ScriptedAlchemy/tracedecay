import { expect, it } from 'vitest';
import type { Actor, Checkout, FileObservation, RepositorySurvey } from '../model.ts';
import { currentHomes, neighbors, observations } from './history.ts';
import { reconstruct, timeline } from './playback.ts';
import { assignDistricts, streets, type Districts } from './residents.ts';

const main = { id: 'primary', name: 'primary', branch: 'main' };
const linked = { id: 'linked', name: 'linked', branch: 'feature' };
const original = 'packages/web/theme.ts';
const intermediate = 'packages/design/theme.ts';
const destination = 'packages/shared/theme.ts';
const replacement = 'packages/new/theme.ts';
const epoch = Date.UTC(2026, 11, 1);
type Changes = RepositorySurvey['changes'];

function file(path: string, offset: number, details: Partial<FileObservation> = {}): FileObservation {
  return {
    id: String(offset),
    path,
    at: new Date(epoch + offset).toISOString(),
    checkoutId: main.id,
    kind: 'file_change',
    status: 'completed',
    ...details,
  };
}

function actor(id: string, files: FileObservation[], checkout: Checkout = main): Actor {
  return {
    id, name: id, files, checkout, provider: 'T3', link: 'root', parentId: null,
    status: null, startedAt: null, endedAt: null,
  };
}

function layout(actors: Actor[], previous: Districts = new Map(), changes?: Changes) {
  const homes = currentHomes(actors, changes && { checkoutId: main.id, branch: main.branch, changes });
  const districts = assignDistricts(actors, previous, homes);
  const rows = streets(
    actors.map((actor) => ({ actor, home: homes.get(actor.id)!, active: [], requests: 0 })),
    new Map(),
    districts,
  ).flat();
  return { homes, districts, rows, row: (id: string) => rows.find((row) => row.actor.id === id)! };
}

it('follows the original file across packages while a recorded rename moves the replacement', () => {
  const edit = file(original, 4_000);
  const first = actor('first', [edit]);
  const steady = actor('steady', [file('packages/api/routes.ts', 4_000)]);
  const visitor = actor('visitor', [file(original, 4_000, { checkoutId: linked.id })], linked);
  const before = layout([first, steady, visitor]);
  const moved = layout([first, steady, visitor], before.districts, [{ from: original, to: intermediate }]);
  expect(moved.row(first.id).home.paths).toEqual(new Set([intermediate]));

  const reused = actor('reused', [file(original, 35_000)]);
  const ambiguous = file(original, 10_250);
  const unsure = actor('unsure', [ambiguous]);
  const rename = file(replacement, 39_000, { action: 'rename', previousPath: original });
  const mover = actor('mover', [rename]);
  const all = [first, steady, visitor, reused, unsure, mover];
  const oldMoves = [
    { from: intermediate, to: destination },
    { from: original, to: destination, before: epoch + 10_000 },
  ];
  const after = layout(all, moved.districts, [{ from: original, to: replacement }, ...oldMoves]);
  expect(after.row(first.id).home.paths).toEqual(new Set([destination]));
  expect(after.row(first.id).home.area).toBe('packages/shared');
  expect(after.row(visitor.id).home.paths).toEqual(new Set([original]));
  expect(after.row(reused.id).home.paths).toEqual(new Set([replacement]));
  expect(after.row(unsure.id).home.uncertain.has(ambiguous)).toBe(true);
  expect(neighbors(mover, replacement, all, after.homes)).toEqual([reused]);
  expect(after.districts.get(steady.id)).toBe(before.districts.get(steady.id));
  expect(after.districts.get(visitor.id)).toBe(before.districts.get(visitor.id));

  const removed = layout(all, after.districts, [
    { from: replacement, to: null }, { from: original, to: null }, ...oldMoves,
  ]);
  expect(removed.row(reused.id).home.paths.size).toBe(0);
  expect(removed.row(mover.id).home.paths.size).toBe(0);
  expect(removed.row(first.id).home.paths).toEqual(new Set([destination]));
  expect(removed.districts.get(first.id)).toBe(after.districts.get(first.id));
  expect(observations(first)).toEqual([edit]);
});

it('keeps the displaced destination out of the moved file’s neighborhood', () => {
  const old = file(destination, 2_000);
  const displaced = actor('displaced', [old]);
  const owner = actor('owner', [file(original, 2_000)]);
  const replacement = actor('mover', [file(destination, 5_000, { action: 'rename', previousPath: original })]);
  const people = [displaced, owner, replacement];
  const after = layout(people);
  expect(after.row(owner.id).home.paths).toEqual(new Set([destination]));
  expect(after.row(displaced.id).home.resolved.get(old)).toBeNull();
  expect(neighbors(owner, destination, people, after.homes)).toEqual([replacement]);
  expect(observations(displaced)).toEqual([old]);
});

it('restores a reserved home after worktree and branch switches', () => {
  const firstEdit = file(original, 4_000);
  const linkedEdit = file(original, 8_000, { checkoutId: linked.id });
  const first = actor('first', [firstEdit, linkedEdit]);
  const peer = actor('peer', [file(original, 4_000)]);
  const initial = layout([first, peer]);
  const initialRow = initial.row(first.id);
  const atLinked = { ...first, checkout: linked };
  const move = [{ from: original, to: destination }];
  const switched = layout([atLinked, peer], initial.districts, move);
  expect(switched.row(first.id).home.paths).toEqual(new Set([original]));
  expect(switched.row(first.id).home.resolved.has(firstEdit)).toBe(false);
  expect(switched.row(peer.id).home.paths).toEqual(new Set([destination]));
  expect(neighbors(atLinked, original, [atLinked, peer], switched.homes)).toEqual([]);

  const alternate = { ...main, branch: 'alternate' };
  const atAlternate = { ...first, checkout: alternate };
  const alt = layout([atAlternate, peer], switched.districts, move);
  expect(alt.row(first.id).home.paths).toEqual(new Set([original]));
  expect(alt.row(peer.id).home.paths).toEqual(new Set([destination]));
  expect(alt.districts.get(peer.id)).toBe(switched.districts.get(peer.id));

  const guest = actor('guest', [file(original, 12_000)]);
  const returned = layout([guest, peer, first], alt.districts, []);
  expect(returned.row(first.id)).toMatchObject({
    district: initialRow.district, lot: initialRow.lot, place: initialRow.place,
  });
  const peerHome = initial.row(peer.id);
  expect(returned.row(peer.id)).toMatchObject({ lot: peerHome.lot, place: peerHome.place });
  expect(new Set(returned.rows.map((row) => `${row.lot}:${row.place}`)).size).toBe(3);
});

it('replays only recorded refactors through the selected moment', () => {
  const edit = file(original, 4_000);
  const linkedEdit = file(original, 40_000, { checkoutId: linked.id });
  const first = actor('first', [edit, linkedEdit], linked);
  const mover = actor('mover', [
    file(intermediate, 10_000, { action: 'rename', previousPath: original }),
    file(destination, 20_000, { action: 'rename', previousPath: intermediate }),
    file(destination, 30_000, { action: 'delete' }),
  ]);
  const newcomer = actor('newcomer', [file(original, 25_000, { action: 'add' })]);
  const live = layout([first, mover, newcomer], new Map(), [{ from: original, to: replacement }]);
  expect(live.row(newcomer.id).home.paths).toEqual(new Set([replacement]));
  const moments = timeline(live.rows);
  const frame = (index: number) => reconstruct([live.rows], moments, index).flat();
  const early = frame(0);
  expect(early.map((row) => row.actor.id)).toEqual([first.id]);
  expect(early[0]?.actor.files).toEqual([edit]);
  expect(early[0]?.actor.checkout?.id).toBe(main.id);
  expect(early[0]?.home?.paths).toEqual(new Set([original]));
  expect(frame(1).find((row) => row.actor.id === first.id)?.home?.paths).toEqual(new Set([intermediate]));
  expect(frame(3).find((row) => row.actor.id === first.id)?.home?.paths).toEqual(new Set([destination]));
  const removed = frame(4);
  expect(removed.find((row) => row.actor.id === first.id)?.home?.paths.size).toBe(0);
  expect(removed.find((row) => row.actor.id === newcomer.id)?.home?.paths).toEqual(new Set([original]));
  expect(frame(5).find((row) => row.actor.id === first.id)?.actor.checkout?.id).toBe(linked.id);
});
