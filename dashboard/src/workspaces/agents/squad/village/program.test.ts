import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { directoryFor, programSchema, readPlace, readProgram } from './program.ts';

it('checks large CLI exports across stream chunks and rejects duplicate or missing records', async () => {
  const header = JSON.stringify({ format: 'bramblewick.program/1', analyzer: 'test', revision: 'rev',
    dirty: false, configuration: 'ts', limitations: [] }).slice(0, -1) + ',"files":[\n';
  const row = JSON.stringify({ path: '世界.ts', digest: 'a', definitions: [], diagnostics: [],
    status: 'partial', limitations: ['x'.repeat(1024 * 1024)] });
  const controller = new AbortController();
  const read = (tail: string) => readProgram(new Blob([header, row, tail]), controller.signal);
  expect(directoryFor(await read('\n]}\n')).files.has('世界.ts')).toBe(true);
  const duplicate = await read('\n,' + row + '\n]}\n');
  expect(() => directoryFor(duplicate)).toThrow(/Duplicate source/);
  await expect(read('\n')).rejects.toThrow(/Incomplete/);
  await expect(read('\n' + row + '\n]}\n')).rejects.toThrow(/separator/);
  controller.abort();
  await expect(read('\n]}\n')).rejects.toMatchObject({ name: 'AbortError' });
});

it('checks a compressed program before opening it and bounds the inflated bytes', async () => {
  const address = { checkoutId: 'checkout', head: 'revision', path: 'file.ts' };
  const raw = JSON.stringify({ format: 'bramblewick.program/1', analyzer: 'test', revision: address.head,
    dirty: false, configuration: 'ts', limitations: ['z'.repeat(100000)],
    files: [{ path: address.path, digest: 'a', definitions: [], diagnostics: [], status: 'partial', limitations: [] }] });
  const read = (text: string, change = {}) => readPlace(async () => ({
    state: 'page', ...address, gzip: true, data: gzipSync(text).toString('base64'), next: null,
    generation: createHash('sha256').update(raw).digest('hex'), offset: 0, ...change,
  }), address, new AbortController().signal);
  expect((await read(raw)).files.get(address.path)?.digest).toBe('a');
  await expect(read(raw + ' ')).rejects.toThrow(/changed during delivery/);
  await expect(read(raw, { checkoutId: 'foreign' })).rejects.toThrow(/verified/);
  await expect(read(raw, { next: 42000 })).rejects.toThrow(/Incomplete/);
  await expect(read('x'.repeat(8 * 1024 * 1024 + 1))).rejects.toThrow(/size limit/);
});

it.each([
  ['timeout', 'Checking this file took too long. Try again.'],
  ['missing', 'This file is no longer in the checkout.'],
  ['unreadable', 'This file could not be read. Check its permissions.'],
  [undefined, 'The file could not be verified in this checkout.'],
] as const)('says why a file did not open: %s', async (cause, message) => {
  await expect(readPlace(async () => ({ state: 'unavailable', ...(cause && { cause }) }),
    { checkoutId: 'checkout', head: 'revision', path: 'file.ts' }, new AbortController().signal)).rejects.toThrow(message);
});

it('rejects native links outside the verified file, caller span, static authorities or link budget', () => {
  const declaration = { name: 'run', owner: '', kind: 'function', line: 1, endLine: 3,
    exported: false, blocks: [], limitations: [] };
  const file = { digest: 'd', status: 'partial', diagnostics: [], limitations: [] };
  const link = { source: 'a', target: 'b', authority: 'syntax_exact', line: 2 };
  const load = (nativeCalls: unknown[]) => directoryFor(programSchema.parse({
    format: 'bramblewick.program/1', analyzer: 'test', revision: 'rev', dirty: false, configuration: 'native',
    limitations: [], files: [
      { ...file, path: 'other.py', definitions: [{ ...declaration, id: 'external' }] },
      { ...file, path: 'main.py', definitions: [{ ...declaration, id: 'a' }, { ...declaration, id: 'b' }], nativeCalls },
    ],
  }));
  expect(load([link]).definitions.size).toBe(3);
  for (const change of [{ source: 'missing' }, { target: 'external' }, { line: 4 }, { authority: 'dynamic_observed' }])
    expect(() => load([{ ...link, ...change }])).toThrow();
  expect(() => load(Array(201).fill(link))).toThrow();
});
