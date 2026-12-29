import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Symbols } from './Symbols.tsx';
import type { Block, Program, InteriorView } from './program.ts';
import { createHash } from 'node:crypto';
import type { PlaceResult, ProjectWork } from '../model.ts';

const metadata = { analyzer: 'test', configuration: 'test', revision: 'rev' };
const file = { path: 'src/shared.ts', digest: 'a'.repeat(64) };
const position = { line: 3, endLine: 3 };
const program: Program = {
  format: 'bramblewick.program/1', ...metadata, dirty: false, limitations: [],
  files: [{ ...file, status: 'analyzed', limitations: [], diagnostics: [], definitions: [
    { id: 'main', name: 'main', owner: '', ...position, kind: 'function', exported: true, limitations: [],
      blocks: [{ id: 'entry', exits: [], operations: [
        { id: 'dispatch', kind: 'call', ...position, text: 'nested()', target: 'child', binding: 'resolved' },
        { id: 'finish', kind: 'return', ...position, text: 'return value' },
      ] }] },
    { id: 'child', name: 'nested', owner: 'main', ...position, kind: 'function', exported: false, limitations: [],
      blocks: [{ id: 'nested-entry', exits: [], operations: [] }] },
  ] }],
};
const site = { definition: 'main', operation: 'dispatch' };
const trace = {
  format: 'bramblewick.recording/1', ...metadata, id: 'run', sources: [file], probes: [site],
  events: [{ ...site, invocation: 'one', host: 'host', at: 3 }],
};

function select(label: string, value: unknown) {
  fireEvent.change(screen.getByLabelText(label), { target: { files: [{ size: 64, text: async () => JSON.stringify(value) }] } });
}
const button = (name: string | RegExp) => screen.getByRole('button', { name });

it('opens a specific call even when the same caller repeats it on one line across pages', async () => {
  const source = structuredClone(program);
  const block = source.files[0]!.definitions[0]!.blocks[0]!;
  const call = block.operations[0]!;
  block.operations = Array.from({ length: 31 }, (_, i) => ({
    ...call, id: 'call-' + i, text: `nested(${i})`,
  }));
  render(<Symbols allowLocalIndex path={file.path} revision="rev" show={vi.fn()} />);
  fireEvent.click(button('Symbols'));
  select('Open local index', source);
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button('Follow nested'));
  fireEvent.click(screen.getByText('31 resolved call sites'));
  expect(button('main src/shared.ts · L3 · Block 1 · Step 1')).toBeTruthy();
  fireEvent.click(button('More callers'));
  fireEvent.click(button('main src/shared.ts · L3 · Block 1 · Step 31'));
  expect(screen.getByText('nested(30)')).toBeTruthy();
});

it('returns from a nested call, keeps focus at the last step, and separates a probe from an observation', async () => {
  const show = vi.fn<(view?: InteriorView) => void>();
  function room() {
    const latest = show.mock.lastCall?.[0];
    return latest && 'definition' in latest ? latest : undefined;
  }
  const view = render(<div className="td-walk" tabIndex={0}>
    <Symbols allowLocalIndex path={file.path} revision="other" inspect={vi.fn()} show={show} />
  </div>);
  fireEvent.click(button('Symbols'));
  select('Open local index', program);
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'main' } });
  fireEvent.click(button(/^main src/));
  expect(screen.queryByText('Inspect working file')).toBeNull();
  fireEvent.click(button('Follow nested'));
  expect(room()?.definition.id).toBe('child');
  fireEvent.click(button('Back'));
  expect(room()?.definition.id).toBe('main');
  const closer = button(/Step closer/);
  closer.focus();
  for (let i = 0; i < 4; i++) fireEvent.click(closer);
  const panel = screen.getByRole('region', { name: 'Symbol directory' });
  expect(document.activeElement).toBe(panel);
  fireEvent.keyDown(panel, { key: 'ArrowDown' });
  expect(room()?.distance).toBe(2.75);
  select('Open recording', { ...trace, revision: 'wrong' });
  expect((await screen.findByRole('alert')).textContent).toContain('Recording rejected');
  select('Open recording', trace);
  fireEvent.click(await screen.findByRole('button', { name: 'Next event' }));
  expect(within(panel).getByText(/No probe/)).toBeTruthy();
  expect(room()?.observed).toEqual(new Set(['dispatch']));
  fireEvent.click(button('Structure'));
  expect(room()?.observed).toBeUndefined();
  fireEvent.click(button('Street'));
  expect(document.activeElement).toBe(view.container.firstChild);
  expect(show.mock.lastCall?.[0]).toBeUndefined();
});

const address = { checkoutId: 'fixture', head: 'rev' };
function placePage(source: Program): Extract<PlaceResult, { state: 'page' }> {
  const bytes = Buffer.from(JSON.stringify(source));
  return { ...address, state: 'page', gzip: false, data: bytes.toString('base64'), offset: 0, next: null,
    generation: createHash('sha256').update(bytes).digest('hex') };
}

it('keeps the inspected path and revision in the heading through a cross-file call and Back', async () => {
  const source = program.files[0]!;
  const dependency = { ...source, path: 'other/shared.ts', definitions: [source.definitions[1]!] };
  const index = { ...program, files: [{ ...source, definitions: [source.definitions[0]!] }, dependency] };
  const { container } = render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={async () => placePage(index)} show={vi.fn()} />);
  fireEvent.click(button('Enter building'));
  const main = await screen.findByRole('button', { name: /^main src/ });
  expect(screen.getByText(/Loaded index only/).textContent).toContain('1 of 2 definitions with operations · 2 operations');
  expect(screen.getByText(/Operation calls/).textContent).toContain('1 resolved · 0 possible · 0 unresolved');
  function expectAddress(path: string) {
    const header = container.querySelector('header')!;
    expect(header.textContent).toContain(path);
    expect(header.textContent).toContain(address.head);
  }
  expectAddress(file.path);
  fireEvent.click(main);
  fireEvent.click(button('Follow nested'));
  expectAddress(dependency.path);
  fireEvent.click(button('Back'));
  expectAddress(file.path);
  fireEvent.click(button('Back'));
  expectAddress(file.path);
});

it('reads an operation span and returns to the selected station and pose', async () => {
  const show = vi.fn<(view?: InteriorView) => void>();
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async input =>
    'source' in input ? { ...input, state: 'source', text: '  const value = nested();\n', nextLine: null,
      truncated: false } : placePage(program));
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button(/Step closer/));
  const room = show.mock.lastCall?.[0];
  fireEvent.click(button('Open operation source'));
  await screen.findByText('const value = nested();');
  expect(readPlaces.mock.lastCall?.[0]).toEqual({ ...address, ...file, source: true, startLine: 3, endLine: 3 });
  fireEvent.click(button('Back'));
  expect(button('call · L3').getAttribute('aria-pressed')).toBe('true');
  expect(show.mock.lastCall?.[0]).toEqual(room);
  expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Symbol directory' }));
});

it('clears the interior when its operation source changed', async () => {
  const show = vi.fn();
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async input =>
    'source' in input ? { state: 'stale' } : placePage(program));
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button('Open operation source'));
  expect((await screen.findByRole('alert')).textContent).toContain('Source changed');
  expect(show.mock.lastCall?.[0]).toBeUndefined();
  expect(button('Retry src/shared.ts')).toBeTruthy();
});

async function openExcerpt(...answers: (PlaceResult | Error)[]) {
  const source: PlaceResult = { ...address, ...file, state: 'source', startLine: 3, endLine: 3,
    text: '  const value = nested();\n', nextLine: null, truncated: false };
  let reads = 0;
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async input => {
    if (!('source' in input)) return placePage(program);
    const answer = answers[reads++] ?? source;
    if (answer instanceof Error) throw answer;
    return answer;
  });
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head} readPlaces={readPlaces} show={vi.fn()} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button('Open operation source'));
  return () => reads;
}
const timeout: PlaceResult = { state: 'unavailable', cause: 'timeout' };

it('reads a source span again after one timeout', async () => {
  const reads = await openExcerpt(timeout);
  await screen.findByText('const value = nested();', {}, { timeout: 4000 });
  expect(reads()).toBe(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  ['a repeated timeout', [timeout, timeout], 'Checking this source took too long. Try again.'],
  ['another failure', [{ state: 'unavailable' }], 'This source could not be checked. Try again, or reopen the file.'],
  ['a lost connection', [new Error('/private/checkout')], 'This source could not be checked. Try again, or reopen the file.'],
  ['a span from another file', [{ ...address, state: 'source', path: 'other.ts', digest: file.digest, startLine: 3, endLine: 3,
    text: 'unverified', nextLine: null, truncated: false }], 'This source could not be checked. Try again, or reopen the file.'],
] satisfies [string, (PlaceResult | Error)[], string][])('says why a source span failed and retries on request after %s', async (_, answers, message) => {
  const reads = await openExcerpt(...answers);
  expect((await screen.findByRole('alert', {}, { timeout: 4000 })).textContent).toBe(message);
  expect(screen.queryByText('unverified')).toBeNull();
  expect(reads()).toBe(answers.length);
  fireEvent.click(button('Try again'));
  await screen.findByText('const value = nested();');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('offers no retry for a source that changed', async () => {
  const reads = await openExcerpt({ state: 'stale' });
  expect((await screen.findByRole('alert')).textContent).toBe('Source changed. Reopen the file before inspecting this span.');
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(reads()).toBe(1);
});

it('names a timeout while opening a file or searching', async () => {
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={async () => timeout} show={vi.fn()} />);
  fireEvent.click(button('Enter building'));
  expect((await screen.findByRole('alert')).textContent).toBe('Checking this file took too long. Try again.');
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search this checkout' }), { target: { value: 'main' } });
  fireEvent.click(button('Find'));
  expect((await screen.findByText('The search took too long. Try again.')).getAttribute('role')).toBe('alert');
});

it('keeps a file update and a resolved call separate from an empty recording', async () => {
  const show = vi.fn();
  const update = { id: 'edit', path: file.path, kind: 'file_change', action: 'update', status: 'completed',
    checkoutId: address.checkoutId, at: '2026-12-12T08:00:05.000Z' } as const;
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    observations={[update]} readPlaces={async () => placePage(program)} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  select('Open recording', { ...trace, events: [] });
  expect(await screen.findByText(/No events were recorded/)).toBeTruthy();
  expect(screen.getByText(/Agent activity · File update · completed/)).toBeTruthy();
  expect(screen.getByText('Binding · resolved')).toBeTruthy();
  expect(screen.queryByText('Recorded execution')).toBeNull();
  expect(show.mock.lastCall?.[0].observed).toBeUndefined();
  expect(screen.queryByRole('button', { name: 'Next event' })).toBeNull();
});

it('rechecks the checkout for local probes, then clears playback when a replacement is invalid', async () => {
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async () => placePage(program));
  const show = vi.fn();
  render(<Symbols path={file.path} checkoutId="fixture" revision="rev" readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button('return · L3'));
  select('Open recording', trace);
  fireEvent.click(await screen.findByRole('button', { name: 'Next event' }));
  await screen.findByText('Recorded execution');
  expect(readPlaces.mock.calls.map(([input]) => input)).toEqual([
    { ...address, path: file.path }, { ...address, ...file }, { ...address, ...file },
  ]);
  expect(screen.queryByLabelText('Open local index')).toBeNull();
  expect(show.mock.lastCall?.[0].observed).toEqual(new Set(['dispatch']));
  expect(button(/call · L3 · Observed/).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(button('Back'));
  expect(button('return · L3').getAttribute('aria-pressed')).toBe('true');
  select('Open recording', { ...trace, configuration: 'other' });
  expect((await screen.findByRole('alert')).textContent).toContain('Recording rejected');
  expect(screen.queryByText('Next event')).toBeNull();
  expect(show.mock.lastCall?.[0].observed).toBeUndefined();
  expect(readPlaces).toHaveBeenCalledTimes(3);
});

it('rechecks a recording before advancing after a checkout edit', async () => {
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>()
    .mockResolvedValueOnce(placePage(program)).mockResolvedValueOnce(placePage(program))
    .mockResolvedValueOnce({ ...placePage(program), generation: 'b'.repeat(64) });
  const show = vi.fn();
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  select('Open recording', trace);
  fireEvent.click(await screen.findByRole('button', { name: 'Next event' }));
  expect((await screen.findByRole('alert')).textContent).toContain('before replaying');
  expect(screen.queryByText('Recorded execution')).toBeNull();
  expect(screen.queryByLabelText('Open recording')).toBeNull();
  expect(show.mock.lastCall?.[0]).toBeUndefined();
});

it('keeps the room opened while the next recording event is checked', async () => {
  const page = placePage(program);
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>().mockResolvedValue(page);
  const show = vi.fn<(view?: InteriorView) => void>();
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head} readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  select('Open recording', { ...trace, events: [...trace.events, { ...trace.events[0]!, operation: 'finish', at: 4 }],
    probes: [...trace.probes, { definition: 'main', operation: 'finish' }] });
  fireEvent.click(await screen.findByRole('button', { name: 'Next event' }));
  await screen.findByText('Recorded execution');
  let finish!: (value: PlaceResult) => void;
  readPlaces.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(button('Next event'));
  const check = readPlaces.mock.lastCall![1];
  expect(check.aborted).toBe(false);
  fireEvent.click(button('Follow nested'));
  expect(show.mock.lastCall?.[0]).toMatchObject({ definition: { id: 'child' } });

  await act(async () => finish(page));
  expect(show.mock.lastCall?.[0]).toMatchObject({ definition: { id: 'child' } });
  expect(check.aborted).toBe(true);
  fireEvent.click(button('Back'));
  expect(show.mock.lastCall?.[0]).toMatchObject({ definition: { id: 'main' }, operation: 0 });
});

it.each(['generation', 'checkout', 'denied', 'failed'])('withdraws the directory after an unsuccessful recording check (%s)', async mismatch => {
  const page = placePage(program);
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>().mockResolvedValueOnce(page);
  if (mismatch === 'failed') readPlaces.mockRejectedValueOnce(new Error('reader failed'));
  else if (mismatch === 'denied') readPlaces.mockResolvedValueOnce({ state: 'unavailable' });
  else readPlaces.mockResolvedValueOnce(mismatch === 'generation'
    ? { ...page, generation: 'b'.repeat(64) } : { ...page, checkoutId: 'other' });
  const show = vi.fn();
  render(<Symbols path={file.path} checkoutId="fixture" revision="rev" readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  select('Open recording', trace);
  expect((await screen.findByRole('alert')).textContent).toContain('recheck');
  expect(screen.queryByText('Next event')).toBeNull();
  expect(screen.queryByLabelText('Open recording')).toBeNull();
  expect(screen.queryByText(/Checkout snapshot/)).toBeNull();
  expect(show.mock.lastCall?.[0]).toBeUndefined();
  expect(button('Retry src/shared.ts')).toBeTruthy();
});

it('drops a late recording check when the reader disappears', async () => {
  let finish!: (value: PlaceResult) => void;
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>().mockResolvedValueOnce(placePage(program))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const props = { path: file.path, checkoutId: 'fixture', revision: 'rev', show: vi.fn() };
  const view = render(<Symbols {...props} readPlaces={readPlaces} />);
  fireEvent.click(button('Enter building'));
  await screen.findByRole('button', { name: /^main src/ });
  await act(async () => select('Open recording', trace));
  view.rerender(<Symbols {...props} />);
  expect(readPlaces.mock.calls[1]![1].aborted).toBe(true);
  await act(async () => finish(placePage(program)));
  expect(screen.queryByText('Next event')).toBeNull();
  expect(screen.queryByLabelText('Open recording')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('opens module operations without treating the file scope as a named impact target', async () => {
  const source = program.files[0]!;
  const scope = { ...source.definitions[0]!, name: '<module>', kind: 'module', exported: false };
  const page = placePage({ ...program, files: [{ ...source, definitions: [scope] }] });
  const inspect = vi.fn();
  const { container } = render(<Symbols path={file.path} checkoutId="fixture" revision="rev"
    readPlaces={async () => page} inspect={inspect} show={vi.fn()} />);
  fireEvent.click(container.querySelector('.td-symbol-open')!);
  fireEvent.click(await screen.findByRole('button', { name: /^<module> / }));
  expect(screen.getByText('nested()')).toBeTruthy();
  expect(screen.queryByText('Inspect impact')).toBeNull();
  fireEvent.click(button('Inspect working file'));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(file.path);
});

it("shows a file's limits inside each of its rooms", async () => {
  const limit = 'Calls are matched only within this file.';
  const page = placePage({ ...program, files: [{ ...program.files[0]!, limitations: [limit] }] });
  const { container } = render(<Symbols path={file.path} checkoutId="fixture" revision="rev" readPlaces={async () => page} show={vi.fn()} />);
  fireEvent.click(container.querySelector('.td-symbol-open')!);
  fireEvent.click(await screen.findByRole('button', { name: /^main / }));
  expect(screen.getByText('nested()')).toBeTruthy();
  expect(screen.getByText(limit)).toBeTruthy();
});

it('retains impact inspection for native module declarations', async () => {
  const source = program.files[0]!;
  const scope = { ...source.definitions[0]!, name: 'store', kind: 'module', blocks: [] };
  const path = 'src/lib.rs';
  const page = placePage({ ...program, files: [{ ...source, path, definitions: [scope] }] });
  const inspect = vi.fn();
  const { container } = render(<Symbols path={path} checkoutId="fixture" revision="rev"
    readPlaces={async () => page} inspect={inspect} show={vi.fn()} />);
  fireEvent.click(container.querySelector('.td-symbol-open')!);
  fireEvent.click(await screen.findByRole('button', { name: /^store / }));
  expect(screen.getByText(/Declaration only/)).toBeTruthy();
  fireEvent.click(button('Inspect impact'));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(path, 'store');
});

it('opens a checkout room on demand, ignores late replies and returns to its file', async () => {
  let finish!: (value: PlaceResult) => void;
  const pending = new Promise<PlaceResult>(resolve => { finish = resolve; });
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async input =>
    'path' in input && input.path === 'old.ts' ? pending : placePage(program));
  const inspect = vi.fn(), show = vi.fn();
  const props = { readPlaces, inspect, show, revision: 'rev', checkoutId: address.checkoutId };
  const view = render(<Symbols {...props} path="old.ts" />);
  expect(readPlaces).not.toHaveBeenCalled();
  fireEvent.click(button('Enter building'));
  expect(screen.queryByLabelText('Open local index')).toBeNull();
  view.rerender(<Symbols {...props} path={file.path} />);
  expect(readPlaces.mock.calls[0]![1].aborted).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  finish({ state: 'stale' });
  expect(show.mock.lastCall?.[0]?.definition.id).toBe('main');
  fireEvent.click(button('Inspect impact'));
  expect(inspect).toHaveBeenCalledWith(file.path, 'main');
  fireEvent.click(button('Follow nested'));
  fireEvent.click(button('Back'));
  expect(show.mock.lastCall?.[0]?.definition.id).toBe('main');
  fireEvent.click(button('Back'));
  expect(screen.getByRole('region', { name: 'Indexed symbols' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(readPlaces).toHaveBeenCalledTimes(2);
});
async function openMethod(path: string, owner: string) {
  const definitions = ['Reader', 'Writer'].map((name, index) => ({
    id: name, owner: name, kind: 'method', name: 'run', line: index + 1, endLine: index + 1,
    exported: false, blocks: [], limitations: [],
  }));
  const page = placePage({ ...program, files: [{ ...program.files[0]!, path, definitions }] });
  const update = { id: 'edit', path, kind: 'file_change', action: 'update', status: 'running',
    checkoutId: address.checkoutId, at: '2026-12-12T08:00:05.000Z' } as const;
  const inspect = vi.fn();
  render(<Symbols path={path} checkoutId={address.checkoutId} revision="rev"
    observations={[update, { ...update, id: 'older', at: '2026-12-11T12:00:00.000Z', status: 'failed' },
      { ...update, path: 'elsewhere.ts', status: 'failed' },
      { ...update, checkoutId: 'other', status: 'cancelled' }]}
    readPlaces={async () => page} show={vi.fn()} inspect={inspect} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: new RegExp('^' + owner + '[.]run ') }));
  return inspect;
}

it.each(['Reader', 'Writer'])('inspects the selected %s method when names collide', async owner => {
  const inspect = await openMethod(file.path, owner);
  const room = screen.getByRole('region', { name: 'Symbol directory' });
  expect(within(room).getByText(file.path + '::' + owner + '::run')).toBeTruthy();
  expect(room.textContent).toContain('Checkout ' + address.checkoutId.slice(0, 6));
  expect(room.textContent).toContain('Agent activity · File update · running');
  expect(room.textContent).not.toMatch(/failed|cancelled/);
  fireEvent.click(button('Inspect impact'));
  expect(inspect).toHaveBeenCalledWith(file.path, file.path + '::' + owner + '::run');
});

it('inspects a top-level function by its qualified name when a method shares its name', async () => {
  const definitions = [['free', '', 'function'], ['method', 'Reader', 'method']].map(([id, owner, kind], index) => ({
    id: id!, owner: owner!, kind: kind!, name: 'run', line: index + 1, endLine: index + 1,
    exported: false, blocks: [], limitations: [],
  }));
  const page = placePage({ ...program, files: [{ ...program.files[0]!, definitions }] });
  const inspect = vi.fn();
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision="rev"
    readPlaces={async () => page} show={vi.fn()} inspect={inspect} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^run src/ }));
  fireEvent.click(button('Inspect impact'));
  expect(inspect).toHaveBeenCalledExactlyOnceWith(file.path, file.path + '::run');
});

it('keeps the entire qualified name at the impact limit', async () => {
  const path = 'a'.repeat(240) + '.ts';
  const inspect = await openMethod(path, 'Reader');
  fireEvent.click(button('Inspect impact'));
  expect(inspect).toHaveBeenCalledWith(path, path + '::Reader::run');
});

it('keeps the file available when a qualified impact query is too long', async () => {
  const path = 'a'.repeat(241) + '.ts';
  const inspect = await openMethod(path, 'Reader');
  expect(screen.queryByText('Inspect impact')).toBeNull();
  expect(screen.getByText(/too long for impact/)).toBeTruthy();
  fireEvent.click(button('Inspect working file'));
  expect(inspect).toHaveBeenCalledWith(path);
});

it('searches on submit, rechecks the selected hit digest and rejects stale results', async () => {
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async input => 'path' in input
    ? { state: 'stale' } : { ...address, state: 'search', hits: [{ ...file, id: 'child', owner: 'main', name: 'nested',
      line: 3, kind: 'function' }], next: null, limitations: ['Partial'] });
  render(<Symbols checkoutId="fixture" revision="rev" readPlaces={readPlaces} show={vi.fn()} />);
  fireEvent.click(button('Symbols'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nested' } });
  expect(readPlaces).not.toHaveBeenCalled();
  fireEvent.click(button('Find'));
  fireEvent.click(await screen.findByRole('button', { name: /^main[.]nested / }));
  expect(readPlaces.mock.calls[1]![0]).toEqual({ ...address, ...file });
  expect((await screen.findByRole('alert')).textContent).toContain('checkout changed');
  expect(screen.queryByLabelText('Block')).toBeNull();
});

it('cancels stale checkout searches when the player changes the query', async () => {
  let finish!: (result: PlaceResult) => void;
  const pending = new Promise<PlaceResult>(resolve => { finish = resolve; });
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(() => pending);
  render(<Symbols {...address} revision="rev" readPlaces={readPlaces} show={vi.fn()} />);
  fireEvent.click(button('Symbols'));
  const box = screen.getByRole('searchbox');
  fireEvent.change(box, { target: { value: 'first' } });
  fireEvent.click(button('Find'));
  fireEvent.change(box, { target: { value: 'second' } });
  expect(readPlaces.mock.calls[0]![1].aborted).toBe(true);
  await act(async () => finish({ ...address, state: 'search', hits: [], next: null, limitations: [] }));
  expect(screen.queryByText(/Partial search/)).toBeNull();
  expect(button('Find').hasAttribute('disabled')).toBe(false);
});

it('removes the previous file when its refresh fails', async () => {
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>()
    .mockResolvedValueOnce(placePage(program)).mockResolvedValueOnce({ state: 'stale' });
  render(<Symbols path={file.path} checkoutId="fixture" revision="rev" readPlaces={readPlaces} show={vi.fn()} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh file' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/checkout changed/);
  expect(screen.queryByRole('region', { name: 'Indexed symbols' })).toBeNull();
  expect(button(/Retry/)).toBeTruthy();
  expect(screen.queryByLabelText('Open local index')).toBeNull();
});

it('withdraws the room, working-file actions and checkout evidence when the reader disappears', async () => {
  const show = vi.fn();
  const props = { path: file.path, checkoutId: 'fixture', revision: 'rev', inspect: vi.fn(), show };
  const readPlaces = vi.fn(async () => placePage(program));
  const view = render(<Symbols {...props} readPlaces={readPlaces} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  expect(button('Inspect impact')).toBeTruthy();
  expect(show.mock.lastCall?.[0]?.definition.id).toBe('main');
  view.rerender(<Symbols {...props} />);
  expect(screen.queryByText('Inspect impact')).toBeNull();
  expect(screen.queryByText('nested()')).toBeNull();
  expect(screen.queryByText(/Checkout snapshot/)).toBeNull();
  const header = view.container.querySelector('header')!;
  expect(header.textContent).not.toContain(file.path);
  expect(header.textContent).not.toContain(props.revision);
  expect(screen.getByText(/Source analysis is unavailable/)).toBeTruthy();
  expect(show.mock.lastCall?.[0]).toBeUndefined();
  view.rerender(<Symbols {...props} readPlaces={readPlaces} />);
  expect(await screen.findByRole('button', { name: /^main src/ })).toBeTruthy();
  expect(readPlaces).toHaveBeenCalledTimes(2);
});

it('discards local playback when a names-only workspace replaces the indexed survey', async () => {
  const show = vi.fn();
  const view = render(<Symbols allowLocalIndex path={file.path} revision={null} show={show} />);
  fireEvent.click(button('Symbols'));
  select('Open local index', program);
  await screen.findByRole('searchbox');
  select('Open recording', trace);
  fireEvent.click(await screen.findByRole('button', { name: 'Next event' }));
  expect(screen.getByText('Recorded execution')).toBeTruthy();
  view.rerender(<Symbols workspace path={file.path} revision={null} show={show} />);
  expect(screen.queryByText('Recorded execution')).toBeNull();
  expect(screen.queryByLabelText('Open recording')).toBeNull();
  expect(screen.queryByLabelText('Open local index')).toBeNull();
  expect(screen.getByText(/lists names only/)).toBeTruthy();
  expect(show.mock.lastCall?.[0]).toBeUndefined();
});

it('clears an interrupted search when the reader is revoked without a change of address', async () => {
  let finish!: (result: PlaceResult) => void;
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(() => new Promise(resolve => { finish = resolve; }));
  const props = { checkoutId: 'fixture', revision: 'rev', show: vi.fn() };
  const view = render(<Symbols {...props} readPlaces={readPlaces} />);
  fireEvent.click(button('Symbols'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'nested' } });
  fireEvent.click(button('Find'));
  view.rerender(<Symbols {...props} />);
  expect(readPlaces.mock.calls[0]![1].aborted).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();
  await act(async () => finish({ ...address, state: 'search', hits: [], next: null, limitations: [] }));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText(/Partial search/)).toBeNull();
  view.rerender(<Symbols {...props} readPlaces={readPlaces} />);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'main' } });
  expect(button('Find').hasAttribute('disabled')).toBe(false);
});

it('binds each sign to its visible floor, keeps the floor on return and removes it on exit', async () => {
  const source = program.files[0]!;
  const definitions = Array.from({ length: 8 }, (_, i) => ({
    ...source.definitions[1]!, id: 'bay-' + i, name: 'room' + i,
    blocks: [{ id: 'block-' + i, exits: [], operations: [] }],
  }));
  const readPlaces = vi.fn(async () => placePage({ ...program, files: [{ ...source, definitions }] }));
  const show = vi.fn();
  const pick = vi.fn().mockReturnValueOnce('bay-0').mockReturnValue('bay-7');
  const view = render(<Symbols path={file.path} checkoutId="fixture" revision="rev"
    readPlaces={readPlaces} show={show} pickDefinition={pick} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: 'Next rooms' }));
  expect(show.mock.lastCall?.[0].definitions).toHaveLength(2);
  const front = view.container.querySelector('.td-file-front')!;
  fireEvent.click(front);
  expect(screen.queryByText('Back')).toBeNull();
  fireEvent.click(front);
  expect(show.mock.lastCall?.[0].definition.id).toBe('bay-7');
  fireEvent.click(button('Back'));
  expect(show.mock.lastCall?.[0].definitions[1].id).toBe('bay-7');
  fireEvent.click(button('Street'));
  expect(view.container.querySelector('.td-file-front')).toBeNull();
  expect(readPlaces).toHaveBeenCalledTimes(1);
});

it('acts only on visible stations and outgoing gates in the current block', async () => {
  const definition = program.files[0]!.definitions[0]!;
  const first = definition.blocks[0]!;
  const blocks: Block[] = [
    { ...first, operations: [...first.operations, { ...first.operations[1]!, id: 'far' }],
      exits: [{ kind: 'true', to: 'then' }] },
    { id: 'then', operations: [{ ...first.operations[1]!, id: 'other', text: 'return fallback' }], exits: [] },
  ];
  const page = placePage({ ...program, files: [{ ...program.files[0]!, definitions: [{ ...definition, blocks }] }] });
  const pickStation = vi.fn(), show = vi.fn();
  const { container } = render(<Symbols path={file.path} checkoutId="fixture" revision="rev"
    readPlaces={async () => page} show={show} pickStation={pickStation} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  function pick(hit: object | undefined) {
    pickStation.mockReturnValueOnce(hit);
    fireEvent.click(container.querySelector('.td-workshop-floor')!, { clientX: 210, clientY: 85 });
    expect(pickStation).toHaveBeenLastCalledWith(210, 85);
  }
  pick(undefined);
  pick({ operationId: 'far' });
  pick({ operationId: 'other' });
  pick({ to: 'then', kind: 'false' });
  expect(show.mock.lastCall?.[0]).toMatchObject({ block: 0, operation: 0 });
  pick({ operationId: 'finish' });
  expect(show.mock.lastCall?.[0]).toMatchObject({ block: 0, operation: 1 });
  expect(screen.getByText('return value')).toBeTruthy();
  pick({ to: 'then', kind: 'true' });
  expect(show.mock.lastCall?.[0]).toMatchObject({ block: 1, operation: 0 });
  expect(screen.getByText('return fallback')).toBeTruthy();
  expect(screen.getByText('Static structure · Possible paths')).toBeTruthy();
  fireEvent.click(button('Back'));
  expect(container.querySelector('.td-workshop-floor')).toBeNull();
  expect(show.mock.lastCall?.[0].file.path).toBe(file.path);
});

it('never applies a workbench to a different gate, revision, analysis or operation', async () => {
  const show = vi.fn();
  const readPlaces = vi.fn(async () => placePage(program));
  const bench = { ...file, ...address, ...metadata, definition: 'main', block: 'entry', operation: 'finish', back: [] };
  const props = { checkoutId: address.checkoutId, revision: address.head, readPlaces, show };
  const view = render(<Symbols {...props} path="other.ts" arrival={bench} />);
  expect(readPlaces).not.toHaveBeenCalled();
  view.rerender(<Symbols {...props} path={file.path} arrival={{ ...bench, head: 'old' }} />);
  expect(readPlaces).not.toHaveBeenCalled();
  for (const changed of [{ analyzer: 'old' }, { configuration: 'different' }, { block: 'gone' },
    { operation: 'missing' }, { definition: 'missing' }, { digest: 'different' }]) {
    view.rerender(<Symbols {...props} path={file.path} arrival={{ ...bench, ...changed }} />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/changed/);
    expect(show.mock.calls.some(([view]) => view?.definition)).toBe(false);
    fireEvent.click(button('Street'));
  }
});

// Two classes declare run() on the same line of one file.
const twins = (() => {
  const source = program.files[0]!;
  const main = source.definitions[0]!;
  return { ...program, files: [{ ...source, definitions: ['Reader', 'Writer'].map(owner =>
    ({ ...main, id: owner, owner, name: 'run', kind: 'method' })) }] };
})();
const twinHit = (owner: string) => ({ ...file, id: owner, owner, name: 'run', kind: 'method', line: position.line });

it.each(['Reader', 'Writer'])('opens the %s room from its same-line checkout search hit', async owner => {
  const show = vi.fn();
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async input => 'path' in input ? placePage(twins)
    : { ...address, state: 'search', hits: ['Reader', 'Writer'].map(twinHit), next: null, limitations: [] });
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={readPlaces} show={show} />);
  fireEvent.click(button('Enter building'));
  await screen.findByRole('button', { name: /^Reader[.]run src/ });
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search this checkout' }), { target: { value: 'run' } });
  fireEvent.click(button('Find'));
  const hits = await screen.findByRole('region', { name: 'Checkout matches' });
  fireEvent.click(within(hits).getByRole('button', { name: new RegExp('^' + owner + '[.]run src') }));
  expect(await screen.findByText(new RegExp('^' + owner + ' · method'))).toBeTruthy();
  expect(show.mock.lastCall?.[0].definition.id).toBe(owner);
  expect(readPlaces.mock.calls.at(-1)![0]).toEqual({ ...address, path: file.path, digest: file.digest });
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['Reader', 'Writer'])('arrives in the %s room from a same-line search hit', async owner => {
  const show = vi.fn();
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={async () => placePage(twins)} show={show} arrival={{ ...address, ...twinHit(owner), back: [] }} />);
  expect(await screen.findByText(new RegExp('^' + owner + ' · method'))).toBeTruthy();
  expect(show.mock.lastCall?.[0].definition.id).toBe(owner);
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['Gone', 'Writer'])('requires a choice on arrival when the search hit carries the wrong ID %s', async id => {
  const show = vi.fn();
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={async () => placePage(twins)} show={show} arrival={{ ...address, ...twinHit('Reader'), id, back: [] }} />);
  expect((await screen.findByRole('alert')).textContent).toContain('no unique address');
  expect(show.mock.calls.some(([view]) => view?.definition)).toBe(false);
  fireEvent.click(button(/^Writer.run src/));
  expect(show.mock.lastCall?.[0].definition.id).toBe('Writer');
});

it('can walk from a remote source preview without losing the originating call or its distance', async () => {
  const source = program.files[0]!;
  const dependency = { ...source, path: 'lib/fold.ts', definitions: [source.definitions[1]!] };
  const index = { ...program, files: [{ ...source, definitions: [source.definitions[0]!] }, dependency] };
  const travel = vi.fn();
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={async () => placePage(index)} show={vi.fn()} travel={travel} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button(/Step closer/));
  fireEvent.click(button('Follow nested'));
  expect(screen.getByText(/Reading source away/)).toBeTruthy();
  expect(travel).not.toHaveBeenCalled();
  fireEvent.click(button('Walk to nested in lib/fold.ts'));
  expect(travel).toHaveBeenCalledWith(expect.objectContaining({
    ...address, path: dependency.path, digest: dependency.digest, definition: 'child', block: 'nested-entry',
    back: [expect.objectContaining({ ...file, definition: 'main', block: 'entry', operation: 'dispatch', distance: 1.5 })],
  }));
});

it('links native declarations in the same building and follows static callers without inventing operations', async () => {
  const show = vi.fn();
  const base = program.files[0]!;
  const source: Program = { ...program, files: [{ ...base, path: 'routes.py', status: 'partial',
    definitions: base.definitions.map(d => ({ ...d, blocks: [] })),
    nativeCalls: [{ source: 'main', target: 'child', authority: 'name_resolved', line: 3 }] }] };
  const view = render(<Symbols path="routes.py" pickDefinition={() => 'child'} checkoutId={address.checkoutId} revision={address.head}
    readPlaces={async () => placePage(source)} show={show} />);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main routes/ }));
  expect(screen.getByText(/Declaration only/)).toBeTruthy();
  expect(show.mock.lastCall?.[0]).toMatchObject({ definitions: [{ id: 'main' }, { id: 'child' }] });
  fireEvent.click(button(/Calls main.nested.*name_resolved.*Call at L3/));
  expect(show.mock.lastCall?.[0]).toMatchObject({ definitions: [{ id: 'child' }, { id: 'main' }] });
  expect(button(/Called by main/)).toBeTruthy();
  expect(screen.queryByLabelText('Block')).toBeNull();
  fireEvent.click(button('Back'));
  expect(button(/Calls main.nested/)).toBeTruthy();
  fireEvent.click(view.container.querySelector('.td-file-front')!);
  expect(button(/Called by main/)).toBeTruthy();
  expect(show.mock.calls.some(([room]) => room?.definition)).toBe(false);
});

const checkout = { path: file.path, checkoutId: address.checkoutId, revision: address.head,
  readPlaces: async () => placePage(program) };

it('returns focus to the walk when an open directory is replaced, without taking it from the composer', async () => {
  const composer = render(<textarea aria-label="Composer" />).getByLabelText('Composer');
  const street = (key: string) => <div className="td-walk" tabIndex={0}>
    <Symbols key={key} {...checkout} show={vi.fn()} />
  </div>;
  const view = render(street('second'));
  const walk = view.container.firstChild;
  fireEvent.click(button('Enter building'));
  (await screen.findByRole('button', { name: /^main src/ })).focus();
  view.rerender(street('first'));
  expect(document.activeElement).toBe(walk);
  fireEvent.click(button('Enter building'));
  await screen.findByRole('button', { name: /^main src/ });
  composer.focus();
  view.rerender(street('second'));
  expect(document.activeElement).toBe(composer);
});

it('focuses the directory when keyboard Back leaves a resumed room, then Escape returns to the walk', async () => {
  const composer = render(<textarea aria-label="Composer" />).getByLabelText('Composer');
  composer.focus();
  const resume = { ...address, path: file.path, digest: file.digest, definition: 'main' };
  const view = render(<div className="td-walk" tabIndex={0}>
    <Symbols resume={resume} {...checkout} show={vi.fn()} />
  </div>);
  const back = await screen.findByRole('button', { name: 'Back' });
  expect(document.activeElement).toBe(composer);
  back.focus();
  fireEvent.keyDown(back, { key: 'Enter' });
  fireEvent.click(back);
  const panel = screen.getByRole('region', { name: 'Symbol directory' });
  expect(screen.getByRole('region', { name: 'Indexed symbols' })).toBeTruthy();
  expect(document.activeElement).toBe(panel);
  fireEvent.keyDown(panel, { key: 'Escape' });
  expect(panel.isConnected).toBe(false);
  expect(document.activeElement).toBe(view.container.firstChild);
});

it('goes back one level per Escape press and keeps a held repeat inside the directory', async () => {
  const escaped = vi.fn();
  document.addEventListener('keydown', escaped);
  const view = render(<div className="td-walk" tabIndex={0}><Symbols {...checkout} show={vi.fn()} /></div>);
  fireEvent.click(button('Enter building'));
  fireEvent.click(await screen.findByRole('button', { name: /^main src/ }));
  fireEvent.click(button('Follow nested'));
  const panel = screen.getByRole('region', { name: 'Symbol directory' });
  const heading = () => panel.querySelector('header strong')?.textContent;
  const press = (repeat: boolean) => fireEvent.keyDown(document.activeElement!, { key: 'Escape', repeat });
  for (const [repeat, expected] of [[false, 'main'], [true, 'main'], [false, 'Symbol directory'], [true, 'Symbol directory']] as const) {
    press(repeat);
    expect(heading()).toBe(expected);
  }
  press(false);
  expect(document.activeElement).toBe(view.container.firstChild);
  document.removeEventListener('keydown', escaped);
  expect(escaped).not.toHaveBeenCalled();
});

it('reopens the called room with its way back when a read lost on arrival is retried', async () => {
  const source = program.files[0]!;
  const index = { ...program, files: [{ ...source, path: 'lib/fold.ts', definitions: [source.definitions[1]!] }] };
  const caller = { ...file, ...address, ...metadata, definition: 'main', block: 'entry', operation: 'dispatch', distance: 1.5 };
  const called = { ...file, ...address, ...metadata, path: 'lib/fold.ts', definition: 'child', block: 'nested-entry' };
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async () => placePage(index))
    .mockResolvedValueOnce({ state: 'unavailable', cause: 'timeout' });
  const travel = vi.fn();
  render(<Symbols path={called.path} checkoutId={address.checkoutId} revision={address.head} readPlaces={readPlaces}
    show={vi.fn()} travel={travel} arrival={{ ...called, back: [caller] }} arrived={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry lib/fold.ts' }));
  await screen.findByText('nested');
  fireEvent.click(button('Back'));
  expect(travel).toHaveBeenCalledWith({ ...caller, back: [] });
});

it('retries a changed file without the room it no longer has', async () => {
  const readPlaces = vi.fn<NonNullable<ProjectWork['readPlaces']>>(async () => placePage(program))
    .mockResolvedValueOnce({ state: 'stale' });
  render(<Symbols path={file.path} checkoutId={address.checkoutId} revision={address.head} readPlaces={readPlaces} show={vi.fn()}
    arrival={{ ...file, ...address, ...metadata, definition: 'main', back: [] }} arrived={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry src/shared.ts' }));
  await screen.findByRole('button', { name: /^main src/ });
  expect(readPlaces.mock.lastCall![0]).toEqual({ ...address, path: file.path });
});
