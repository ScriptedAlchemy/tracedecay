import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createWorker } from '../../engine.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';
import { frame } from './replies.ts';

export type Files = Record<string, string>;

/** A checkout with these files and what a review of it reports, one text for each row. */
export async function checkout(files: Files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-unused-')));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const put = async (files: Files) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
  };
  git('init', '-q', '-b', 'main', '--template=');
  await put(files);
  const reader = createWorker({ projectId: 'test', workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon));
  const review = async (filePath?: string, limit = 200) => {
    const answer = frame(await reader.query({ input: { projectCode: { operation: 'dead-code', limit, ...(filePath && { filePath }) } } })) as unknown as ProjectCodeAnswer;
    return { rows: answer.nodes.map(row => `${row.path} ${row.name}`), notes: answer.coverage.limitations.join('\n') };
  };
  return { root, git, put, review, [Symbol.asyncDispose]: async () => { await reader.close(); await rm(root, { recursive: true, force: true }); } };
}
