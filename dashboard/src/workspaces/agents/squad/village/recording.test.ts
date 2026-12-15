import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRecorder } from '../../../../../scripts/bramblewick-record/recorder';
import { programSchema, type Definition, type Program } from './program';
import { parseRecording, type Recording } from './recording';

const source = `export function makeRun(host, start, probes, ids) {
  const state = { privateValue: host.privateValue };
  return function run() {
    const invocation = probes.begin(host, ids.definition);
    if (!start) {
      probes.observe(invocation, ids.unavailable);
      throw new Error('unavailable');
    }
    const saved = state.pending;
    if (saved) {
      probes.observe(invocation, ids.read, { state, async: saved });
      return saved;
    }
    const pending = start();
    state.pending = pending;
    probes.observe(invocation, ids.write, { state, async: pending });
    return pending;
  };
}

export async function waitFor(host, pending, probes, ids) {
  const invocation = probes.begin(host, ids.definition);
  const result = await pending;
  probes.observe(invocation, ids.wait, { async: pending, outcome: 'resolve' });
  return result;
}`;

const sources = new Map([
  ['memo.mjs', Buffer.from(source)],
  ['broken.mjs', Buffer.from('export function broken() { const = ; }')],
]);
function readSource(path: string) {
  const bytes = sources.get(path);
  if (!bytes) throw new Error(`Missing source ${path}.`);
  return bytes;
}

type Host = { privateValue: string };
type Probes = ReturnType<typeof createRecorder>;
type Runtime = {
  makeRun(host: Host, start: () => Promise<string>, probes: Probes, ids: { definition: string; read: string; write: string; unavailable: string }): () => Promise<string>;
  waitFor(host: Host, pending: Promise<string>, probes: Probes, ids: { definition: string; wait: string }): Promise<string>;
};

function deferred() {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

function operation(definition: Definition, kind: string, fragment: string) {
  const found = definition.blocks.flatMap(block => block.operations)
    .find(item => item.kind === kind && item.text.includes(fragment));
  if (!found) throw new Error(`Missing ${kind} operation for ${fragment}.`);
  return found.id;
}

describe('Bramblewick recording', () => {
  let directory: string | undefined;
  let program: Program;
  let input: Recording;
  let json: string;

  beforeAll(async () => {
    const analyzer = new URL('../../../../../scripts/bramblewick-index/analyze.mjs', import.meta.url);
    const { analyze } = await import(/* @vite-ignore */ analyzer.href);
    program = programSchema.parse(analyze([
      ...Array.from(sources, ([path, bytes]) => ({ path, text: bytes.toString('utf8') })),
      { path: 'other.rs', digest: 'git:' + 'a'.repeat(40), status: 'unsupported' },
    ], { revision: '310de164a19c0a298ab6a8228a174c5e68acf1ec' }));
    const file = program.files.find(item => item.path === 'memo.mjs');
    const run = file?.definitions.find(definition => definition.name === 'run');
    const wait = file?.definitions.find(definition => definition.name === 'waitFor');
    if (!run || !wait) throw new Error('Generated program was missing runtime definitions.');
    const runIds = {
      definition: run.id, read: operation(run, 'read', 'state.pending'), write: operation(run, 'write', 'state.pending'),
      unavailable: operation(run, 'throw', 'unavailable'),
    };
    const waitIds = { definition: wait.id, wait: operation(wait, 'await', 'await pending') };

    const plan = {
      readSource,
      probes: [
        { definition: run.id, operation: runIds.read },
        { definition: run.id, operation: runIds.write },
        { definition: run.id, operation: runIds.unavailable },
        { definition: wait.id, operation: waitIds.wait },
      ],
    };
    const probes = createRecorder(program, plan);
    const runtimeUrl = `data:text/javascript;base64,${readSource('memo.mjs').toString('base64')}`;
    const runtime: Runtime = await import(/* @vite-ignore */ runtimeUrl);
    const a = deferred();
    const b = deferred();
    const hostA = { privateValue: 'host-A-sensitive' };
    const hostB = { privateValue: 'host-B-sensitive' };
    const runA = runtime.makeRun(hostA, () => a.promise, probes, runIds);
    const runB = runtime.makeRun(hostB, () => b.promise, probes, runIds);
    let thenReads = 0;
    Object.defineProperty(a.promise, 'then', { get() { thenReads++; return Promise.prototype.then; } });

    const first = runA();
    const second = runA();
    const other = runB();
    expect(first).toBe(a.promise);
    expect(second).toBe(first);
    expect(other).toBe(b.promise);
    expect(other).not.toBe(first);
    expect(thenReads).toBe(0);

    const firstResult = runtime.waitFor(hostA, first, probes, waitIds);
    const secondResult = runtime.waitFor(hostA, second, probes, waitIds);
    const otherResult = runtime.waitFor(hostB, other, probes, waitIds);
    b.resolve('runtime-B-sensitive');
    expect(await otherResult).toBe('runtime-B-sensitive');
    a.resolve('runtime-A-sensitive');
    expect(await Promise.all([firstResult, secondResult])).toEqual(['runtime-A-sensitive', 'runtime-A-sensitive']);
    expect(thenReads).toBe(0);

    directory = await mkdtemp(join(tmpdir(), 'bramblewick-record-'));
    const output = join(directory, 'run.json');
    await probes.write(output);
    await expect(probes.write(join(directory, 'second.json'))).rejects.toThrow(/sealed/);
    await expect(createRecorder(program, plan).write(output)).rejects.toThrow(/EEXIST/);
    expect(await readdir(directory)).toEqual(['run.json']);
    json = await readFile(output, 'utf8');
    input = JSON.parse(json);
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true });
  });

  it('imports only witnessed operations and preserves the actual identity across concurrent calls', () => {
    const { events } = parseRecording(input, program);
    expect(events).toHaveLength(6);
    const [first, second, other, otherSettled, firstSettled, secondSettled] = events;
    expect(first?.state).toBeTruthy();
    expect(first?.asyncId).toBeTruthy();
    expect(second).toMatchObject({ definition: first?.definition, host: first?.host, state: first?.state, asyncId: first?.asyncId });
    expect(second?.operation).not.toBe(first?.operation);
    expect(other?.host).not.toBe(first?.host);
    expect(other?.state).not.toBe(first?.state);
    expect(other?.asyncId).not.toBe(first?.asyncId);
    expect(otherSettled).toMatchObject({ asyncId: other?.asyncId, host: other?.host, outcome: 'resolve' });
    expect(firstSettled).toMatchObject({ asyncId: first?.asyncId, host: first?.host, outcome: 'resolve' });
    expect(secondSettled).toMatchObject({ asyncId: second?.asyncId, host: second?.host, outcome: 'resolve' });
    expect(new Set(events.map(event => event.invocation)).size).toBe(6);
  });

  it('checks every indexed source before recording, including unchanged paths outside the probes', () => {
    expect(input.sources.map(item => item.path)).toEqual(['broken.mjs', 'memo.mjs']);
    for (const changed of sources.keys()) {
      expect(() => createRecorder(program, {
        probes: input.probes,
        readSource: path => path === changed ? Buffer.concat([readSource(path), Buffer.from(' ')]) : readSource(path),
      })).toThrow(/Tested source digest/);
    }
    expect(() => createRecorder(program, {
      probes: input.probes, readSource: () => { throw new Error('unavailable bytes'); },
    })).toThrow(/unavailable bytes/);
  });

  it('distinguishes declared, unobserved probes from operations without probes', () => {
    const observed = new Set(input.events.map(event => event.operation));
    const missing = input.probes.filter(site => !observed.has(site.operation));
    expect(missing).toHaveLength(1);
    const run = program.files.find(file => file.path === 'memo.mjs')!.definitions.find(def => def.name === 'run')!;
    expect(missing[0]).toEqual({ definition: run.id, operation: operation(run, 'throw', 'unavailable') });
    const [first, ...others] = input.probes;
    expect(() => parseRecording({ ...input, probes: others }, program)).toThrow(/declared probe/);
    expect(() => parseRecording({ ...input, probes: [...input.probes, first] }, program)).toThrow(/Duplicate probe/);
    expect(() => parseRecording({ ...input, probes: undefined }, program)).toThrow();
    expect(() => createRecorder(program, {
      readSource, probes: [{ definition: run.id, operation: 'stale' }],
    })).toThrow(/unknown definition or operation/);
    const recorder = createRecorder(program, { readSource, probes: others });
    expect(() => recorder.begin({}, 'missing')).toThrow(/No probes/);
    const token = recorder.begin({}, run.id);
    expect(() => recorder.observe(token, first!.operation)).toThrow(/declared probe/);
  });

  it('keeps compiler diagnostics and runtime values out of the recording', () => {
    const broken = program.files.find(file => file.path === 'broken.mjs');
    expect(broken?.diagnostics.length).toBeGreaterThan(0);
    expect(input.sources.some(file => file.path === 'broken.mjs')).toBe(true);
    expect(input.events.every(event => broken?.definitions.every(definition => definition.id !== event.definition))).toBe(true);
    expect(json).not.toMatch(/sensitive|privateValue|diagnostics/);
    expect(() => parseRecording({ ...input, diagnostics: broken?.diagnostics }, program)).toThrow(/Unrecognized key/);
  });

  it('rejects a revision, analyzer, exact configuration, or source identity mismatch', () => {
    for (const field of ['revision', 'analyzer', 'configuration'] as const) {
      expect(() => parseRecording({ ...input, [field]: `${input[field]} ` }, program)).toThrow(field);
    }
    const sources = input.sources.map(entry => ({ ...entry, digest: 'changed' }));
    expect(() => parseRecording({ ...input, sources }, program)).toThrow(/digest/);
    expect(() => parseRecording({ ...input, sources: input.sources.slice(1) }, program)).toThrow(/missing/);
    expect(() => parseRecording({ ...input, sources: [...input.sources, ...input.sources] }, program)).toThrow(/source path/);
  });

  it('rejects dangling operations, time reversal, reassigned invocations, and conflicting outcomes', () => {
    const [first, second, other, , settled] = input.events;
    if (!first || !second || !other || !settled) throw new Error('Recording is missing runtime events.');
    for (const [events, error] of [
      [[{ ...first, definition: settled.definition }], /unknown definition or operation/],
      [[{ ...first, at: second.at + 1 }, second], /time order/],
      [[first, { ...other, invocation: first.invocation }], /definition or host/],
      [[{ ...first, outcome: 'return' }], /outcome does not match/],
      [[{ ...settled, asyncId: undefined }], /promise ID/],
      [[settled, { ...settled, invocation: 'invocation-extra', outcome: 'reject' }], /same promise/],
      [[{ ...first, payload: 'private' }], /Unrecognized key/],
    ] as const) {
      expect(() => parseRecording({ ...input, events }, program)).toThrow(error);
    }
  });

  it('rejects tokens from another recorder and thenables without inspecting them', () => {
    const first = createRecorder(program, { readSource, probes: input.probes });
    const second = createRecorder(program, { readSource, probes: input.probes });
    const event = input.events[0]!;
    const token = first.begin({}, event.definition);
    const thenable = { get then(): never { throw new Error('getter was observed'); } };
    expect(() => second.observe(token, event.operation)).toThrow(/Invocation token/);
    expect(() => first.observe(token, event.operation, { async: thenable as unknown as Promise<unknown> })).toThrow(/native Promise/);
  });
});
