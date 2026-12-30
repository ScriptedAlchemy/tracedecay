import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { hostReader } from '../../src/core/hostFiles.mjs';
import { HostedSourceResult, matchesSource, WorkerSourceQuery } from '../../src/core/hostedSource.ts';
import { queryFailure } from '../../src/core/queryFailure.ts';
import { readSourceRange } from '../../src/core/sourceRange.ts';
import { checkSources } from '../../src/core/sourceReader.mjs';
import { workerSource } from '../../src/core/workerSource.ts';
import { hostReadFrames } from '../hostGitFixture.mjs';

const range = { path: 'file.ts', startLine: 1, endLine: 2 };
const decode = Schema.decodeUnknownSync(WorkerSourceQuery, { onExcessProperty: 'error' });

test('source requests and replies stay inside a single bounded selector and frame', () => {
  for (const query of [
    ...['../secret', '/etc/passwd', 'a\\b', 'a/.Git/config', 'a//b', '界'.repeat(121)].map(path => ({ ...range, path })),
    { ...range, endLine: 2001 }, { ...range, startLine: 3 }, { ...range, maxBytes: 65537 },
    { ...range, symbol: { name: 'f' } }, { ...range, repository: 'foreign' },
    { symbol: { name: 'f', filePath: '../outside' } }, { symbol: { name: 'x'.repeat(513) } },
  ]) assert.throws(() => decode(query), Schema.isSchemaError);
  const result = { ...range, state: 'range', checkoutPath: '/repo', totalLines: 2, text: 'a\nb',
    truncated: false, nextLine: null, digest: 'a'.repeat(64) } as const;
  assert.ok(matchesSource(range, result));
  assert.ok(!matchesSource({ ...range, maxBytes: 2 }, result));
  assert.ok(!matchesSource({ ...range, path: 'other.ts' }, result));
  assert.ok(!matchesSource({ symbol: { name: 'f' } }, result));
  assert.ok(!Schema.is(HostedSourceResult)({ ...result, text: '"'.repeat(32768) }));
});

test('a complete range must reach the requested end or the end of the file', async () => {
  const query = { ...range, maxBytes: 4 };
  const page = async (text: string) => ({
    state: 'range' as const, checkoutPath: '/repo',
    ...await Effect.runPromise(readSourceRange(query, () => Effect.succeed(Buffer.from(text)))),
  });
  const first = await page('abc\ndef\n');
  assert.ok(matchesSource(query, first));
  const incomplete = { ...first, truncated: false, nextLine: null };
  assert.ok(Schema.is(HostedSourceResult)(incomplete));
  assert.ok(!matchesSource(query, incomplete));
  assert.ok(!matchesSource(query, { ...incomplete, endLine: 2 }));
  assert.ok(matchesSource(query, await page('\r\n\r\n')));
  assert.ok(matchesSource(query, await page('a\nb')));
  assert.ok(matchesSource(query, await page('abc\n')));
  assert.ok(matchesSource(query, await page('abcdef')));
});

test('range reads require current host bytes and refuse ignored files and links', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-source-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['init', '-q', '--template=', root], { env });
  const file = join(root, range.path);
  await writeFile(file, 'abc\ndef\n');
  await writeFile(join(root, '.gitignore'), 'ignored\n');
  await writeFile(join(root, 'ignored'), 'private');
  await symlink(file, join(root, 'link'));
  await symlink(root, join(root, 'folder'), 'dir');
  let mode = 'read';
  const channel = hostReader(({ id, read }) => Effect.sync(() => {
    if (mode === 'deny') return channel.receive({ id, read: { checkoutBytes: { state: 'denied' } } });
    if (mode === 'edit' && read.checkoutBytes.validateOnly) writeFileSync(file, 'changed');
    for (const frame of hostReadFrames(read, root, env)) channel.receive({ id, read: frame });
  }));
  const request = (path: string) => workerSource(root, root, { ...range, path, maxBytes: 4 },
    () => Effect.die('unexpected symbols'), (_head: unknown, files: { path: string }[]) => checkSources(root, files));
  const run = (path = range.path) => Effect.runPromise(channel.during(1, root, request(path)));
  const reply = await run();
  assert.equal(reply.state, 'range');
  assert.equal(reply.text, 'abc\n');
  assert.equal(reply.nextLine, 2);
  assert.ok(Schema.is(HostedSourceResult)(reply));
  assert.deepEqual(await Effect.runPromise(request(range.path)), queryFailure('unreadable'));
  for (const path of ['ignored', 'link', 'folder/file.ts']) assert.deepEqual(await run(path), queryFailure('unreadable'));
  mode = 'deny';
  assert.deepEqual(await run(), queryFailure('unreadable'));
  mode = 'edit';
  assert.deepEqual(await run(), queryFailure('stale'));
});
