import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WalkPicker } from './bramblewick.tsx';
import type { FileGate, RepositorySurvey } from './workspaces/agents/squad/model.ts';
import { fileAddress } from './workspaces/agents/squad/village/coastalDistrict.ts';

function trip(offset = 12, visible: 'gate' | 'parent' | 'previous' | 'loading' = 'gate') {
  const current = { projectId: 'project', checkoutId: 'west' };
  const places = ['west', 'east'].map(id => ({ id, label: id, group: 'Local checkouts' }));
  const path = 'src/beta.ts';
  const road = fileAddress('west', path);
  const gate: FileGate = {
    checkoutId: 'west', branch: 'main', head: 'head', path,
    route: { path: road, near: 1, far: 2, length: 3 }, pose: { path: road, side: 0, facing: 1, distance: 3 },
  };
  const entry = { path, folder: false, parcel: 35, files: 1, changed: 0, extension: '.ts' };
  const first = { ...entry, path: 'src/alpha.ts', parcel: 34 };
  const home: RepositorySurvey = {
    checkoutId: 'west', branch: 'main', head: 'head', baseline: null, shallow: false, count: offset + 2, total: offset + 2,
    partial: false, directoryRevision: 'street', observedAt: 1, tips: [], changes: [], largest: [],
    entries: [{ ...first, ordinal: offset }, entry],
  };
  const gates = new Map([['west', gate]]);
  const query = vi.fn().mockResolvedValue([current]);
  const located = { ...home, entries: [first, { ...entry, ordinal: offset + 1 }] };
  const read = vi.fn().mockResolvedValue(located);
  const walk = vi.fn(), withdraw = vi.fn();
  const root = visible === 'parent' || visible === 'loading';
  if (visible !== 'gate') {
    gate.street = { ordinal: offset + 1, parcel: entry.parcel, directoryRevision: 'street' };
    offset = root ? 0 : offset - 12;
  }
  const page = visible === 'gate' ? home : {
    ...home, directoryRevision: root ? 'root' : 'street',
    entries: [{ ...entry, path: root ? 'src' : 'src/earlier.ts', folder: root }],
  };
  if (visible === 'loading') read.mockResolvedValueOnce(page);
  const location = { directory: root ? '' : 'src', offset };
  const props = { current, places, gates, query, location, read, walk, withdraw };
  const view = render(<WalkPicker home={visible === 'loading' ? undefined : page} {...props} />);
  const picker = screen.getByRole('combobox', { name: 'Walk to checkout' });
  const choose = (value: string) => act(async () => { fireEvent.change(picker, { target: { value } }); });
  return { gate, gates, query, located, read, walk, withdraw, choose, places, picker, view, page, props };
}

it.each([0, 12, 36])('returns to the second door without a prior ordinal at offset %i', async offset => {
  const { query, read, walk, withdraw, choose, places, gate, picker } = trip(offset);
  await choose('west');
  expect(query).toHaveBeenCalledWith('projects', {}, expect.any(AbortSignal));
  expect(read).toHaveBeenCalledWith({ directory: 'src', locate: gate.path, branches: false, offset: 0 }, expect.any(AbortSignal));
  expect(walk).toHaveBeenCalledWith(places[0], expect.objectContaining({ gate, query: { directory: 'src', offset, branches: false } }));
  expect(withdraw).not.toHaveBeenCalled();
  expect(picker.isConnected).toBe(true);
});

it.each(['parent', 'previous', 'loading'] as const)('restores the verified saved street after moving to the %s page', async visible => {
  const { read, walk, withdraw, choose, places, gate, located, gates } = trip(24, visible);
  await choose('west');
  expect(read).toHaveBeenCalledTimes(visible === 'loading' ? 2 : 1);
  expect(walk).toHaveBeenCalledWith(places[0], {
    gate, page: located, query: { directory: 'src', offset: 24, branches: false }, parents: [{ directory: '', offset: 0 }],
  });
  expect(withdraw).not.toHaveBeenCalled();
  expect(gates.get('west')).toBe(gate);
});

it.each(['projects', 'locate'])('keeps a held %s return when the parent survey arrives', async stage => {
  const { props, gate, choose, view, picker, page, located } = trip(24, 'loading');
  const { query, read, walk, withdraw, current, places } = props;
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  if (stage === 'projects') query.mockReturnValueOnce(hold.then(() => [current]));
  else read.mockReturnValueOnce(hold.then(() => located));
  await choose('west');
  const signal = stage === 'projects' ? query.mock.calls[0]![2] : read.mock.calls[1]![1];
  view.rerender(<WalkPicker {...props} home={page} />);
  expect(picker.isConnected).toBe(true);
  expect(signal.aborted).toBe(false);
  expect(walk).not.toHaveBeenCalled();
  await act(async () => release());
  expect(walk).toHaveBeenCalledWith(places[0], expect.objectContaining({ gate, page: located }));
  expect(withdraw).not.toHaveBeenCalled();
});

it('rejects changed evidence on the saved page even after leaving the folder', async () => {
  const { read, walk, withdraw, choose, located } = trip(24, 'parent');
  read.mockResolvedValue({ ...located, directoryRevision: 'replaced' });
  await choose('west');
  expect(withdraw).toHaveBeenCalledOnce();
  expect(walk).not.toHaveBeenCalled();
});

it.each(['removed', 'replaced', 'unreadable', 'revision', 'missing', 'moved'])('retires a %s home gate without a focus event', async state => {
  const { query, read, walk, withdraw, choose, located, gates } = trip();
  if (state === 'removed') query.mockResolvedValue([]);
  if (state === 'replaced') query.mockResolvedValue([{ projectId: 'other', checkoutId: 'west' }]);
  if (state === 'unreadable') query.mockRejectedValue(new Error('unavailable'));
  if (state === 'revision') read.mockResolvedValue({ ...located, head: 'new' });
  if (state === 'missing') read.mockResolvedValue({ ...located, entries: [] });
  if (state === 'moved') read.mockResolvedValue({ ...located, entries: [located.entries[0], { ...located.entries[1], parcel: 36 }] });
  await choose('west');
  expect(read).toHaveBeenCalledTimes(['revision', 'missing', 'moved'].includes(state) ? 1 : 0);
  expect(gates.size).toBe(0);
  expect(withdraw).toHaveBeenCalledOnce();
  expect(walk).not.toHaveBeenCalled();
});

it.each(['leave', 'redirect', 'folder', 'page', 'reader'])('ignores a late home lookup after a %s change', async action => {
  const { read, walk, withdraw, choose, located, places, view, props } = trip();
  let finish!: (value: RepositorySurvey) => void;
  read.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await choose('west');
  const signal = read.mock.calls[0]![1] as AbortSignal;
  if (action === 'leave') view.unmount();
  else if (action === 'redirect') await choose('east');
  else if (action === 'reader') view.rerender(<WalkPicker {...props} read={vi.fn()} home={undefined} />);
  else view.rerender(<WalkPicker {...props} home={undefined}
    location={action === 'folder' ? { directory: 'lib', offset: 12 } : { directory: 'src', offset: 0 }} />);
  expect(signal.aborted).toBe(true);
  await act(async () => finish(located));
  expect(walk.mock.calls).toEqual(action === 'redirect' ? [[places[1]]] : []);
  expect(withdraw).not.toHaveBeenCalled();
});
