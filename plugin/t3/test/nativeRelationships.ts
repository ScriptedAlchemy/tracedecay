import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createWorker } from '../engine.mjs';
import { readCode } from '../src/codeQueryDefinition.ts';
import { nativeAddon } from './engineResources.mjs';

/** A two-file checkout read by the native engine, for the file preview's relationships. */
export const decodeQuery = Schema.decodeUnknownSync(readCode.input);
const decodeResult = Schema.decodeUnknownSync(readCode.output, { onExcessProperty: 'error' });
export const scope = { environmentId: 'env', projectId: 'project', threadId: 'thread' };
export const text = 'export function load() {}\nexport function run() { load(); }\n';
export const data = { path: 'lib.ts', text, initialLine: null, workspaceRevision: null };
export type Query = typeof readCode.input.Type;
export type Result = typeof readCode.output.Type;

export async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-relationships-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '--template=', root], {
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(root, 'lib.ts'), text);
  await writeFile(join(root, 'lib.test.ts'), "import { run } from './lib';\nit('works', () => { run(); });\n");
  const reader = createWorker({ projectId: scope.projectId, workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon));
  t.onTestFinished(() => reader.close());
  return { root, query: async (input: Query) => decodeResult(await reader.query({ input: { projectCode: input } })) };
}
