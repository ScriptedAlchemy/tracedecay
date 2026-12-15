import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { directoryFor, readPlace, readProgram } from './program.ts';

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
