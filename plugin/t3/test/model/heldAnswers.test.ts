import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test, type TestContext } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { HostSources, type SourceQuery, type SourceRow } from '../../src/core/hostFiles.ts';
import { findWords, openWords } from '../../src/core/wordIndex.ts';
import { nativeAddon } from '../engineResources.mjs';

// heldSearch.tla.ts and heldWords.tla.ts describe when wordIndex.ts takes a stamp and when it forgets one. Those are
// steps and no rule that a model can import, so these tests hold the reader to them.
const api = createRequire(import.meta.url)(nativeAddon);
// A file has no stamp for two seconds after a change.
const settledMs = 2_200;

async function folder(t: TestContext, files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-held-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
  return root;
}

/** T3's reader of the files on disk. Each question gets a service of its own. `during` runs after T3 read them and before its reply arrives. */
function host(root: string, during: () => Promise<void> = async () => {}) {
  const sent: string[] = [];
  const read = ({ files }: SourceQuery) => Effect.promise(async () => {
    const rows = files.map(({ path, version: known }): SourceRow => {
      const bytes = readFileSync(join(root, path)), size = bytes.length;
      const version = bytes.toString('hex').padStart(64, '0').slice(-64);
      if (known === version) return { state: 'unchanged', size, version };
      sent.push(path);
      return { state: 'read', size, version, bytes } as SourceRow;
    });
    await during();
    return rows;
  });
  return { sent, service: () => ({ root, read }) };
}

test('a file that changes while T3 reads it is read again by the next question', async t => {
  const root = await folder(t, { 'a.ts': 'river()' });
  let edits = 0;
  const { service } = host(root, async () => {
    if (edits++) return;
    await writeFile(join(root, 'a.ts'), 'shore()');
    await wait(settledMs);
  });
  const holders = async (name: string) => {
    const view = await Effect.runPromise(openWords(api, root, ['a.ts'], undefined, undefined).pipe(Effect.provideService(HostSources, service())));
    return [...view.holders([name])[0]?.keys() ?? []];
  };
  assert.deepEqual(await holders('river'), ['a.ts'], 'the first answer has the words that T3 read');
  assert.deepEqual(await holders('shore'), ['a.ts']);
  assert.deepEqual(await holders('river'), []);
});

test('a file that many questions left out is sent again, because the index forgot its words', async t => {
  const root = await folder(t, { 'a.ts': 'river()', 'b.ts': 'shore()' });
  await wait(settledMs);
  const { sent, service } = host(root);
  const ask = (...paths: string[]) => Effect.runPromise(openWords(api, root, paths, undefined, undefined).pipe(Effect.provideService(HostSources, service())));
  await ask('a.ts', 'b.ts');
  for (let question = 0; question < 40; question++) await ask('b.ts');
  const view = await ask('a.ts', 'b.ts');
  assert.deepEqual([...view.holders(['river'])[0]?.keys() ?? []], ['a.ts']);
  assert.deepEqual(sent, ['a.ts', 'b.ts', 'a.ts']);
});

test('what T3 found in a file does not outlast an edit made during its search', async t => {
  const root = await folder(t, { 'a.ts': 'shore()' });
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'add', 'a.ts']);
  let edited = false;
  const ask = (name: string) => {
    const search = (terms: readonly (readonly string[])[]) => Effect.promise(async () => {
      const text = readFileSync(join(root, 'a.ts'), 'utf8');
      const found = terms.map(term => new Set(term.every(part => text.includes(part)) ? ['a.ts'] : []));
      if (!edited && terms.flat().includes(name)) {
        edited = true;
        await writeFile(join(root, 'a.ts'), 'river()');
        await wait(settledMs);
      }
      return { found, unsearched: [] };
    });
    const service = { ...host(root).service(), search, left: () => ({ reads: Infinity, bytes: Infinity }),
      searched: { found: new Map<string, Set<string>>(), unsearched: new Set<string>(), failed: false } };
    return Effect.runPromise(findWords(api, root, ['a.ts'], undefined, 60_000, { tracked: new Set(['a.ts']), unread: new Set() }).pipe(
      Effect.flatMap(words => words.find([name])), Effect.map(([found]) => [...found?.keys() ?? []]),
      Effect.provideService(HostSources, service)));
  };
  assert.deepEqual(await ask('river'), [], 'T3 searched the file before the edit');
  assert.deepEqual(await ask('river'), ['a.ts']);
});
