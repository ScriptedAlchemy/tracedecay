import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import type { ImpactResult } from '../../src/core/impact.ts';
import { installStandalone, runCli } from '../standaloneFixture.mjs';

const source = `pub fn target() -> i32 { 42 }
pub fn caller() -> i32 { target() }

#[cfg(test)]
mod tests {
    #[test]
    fn reaches_target() {
        assert_eq!(super::caller(), 42);
    }
}
`;

test('portable standalone CLI returns callers and reaching tests without a daemon', async t => {
  const matrixRoot = await realpath(await mkdtemp(join(tmpdir(), 'td-caller-matrix-')));
  t.onTestFinished(() => rm(matrixRoot, { recursive: true, force: true }));
  const installation = await installStandalone(matrixRoot);
  const project = join(matrixRoot, 'matrix-project');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: matrixRoot, env: installation.env });
  git('init', '-q', '-b', 'main', project);
  await writeFile(join(project, 'lib.rs'), source);
  git('-C', project, 'add', 'lib.rs');
  git('-C', project, '-c', 'user.name=Caller Matrix', '-c', 'user.email=matrix@example.invalid', 'commit', '-qm', 'fixture');
  const history = join(matrixRoot, 'standalone.sqlite');
  const report = runCli(installation, matrixRoot, 'impact', [
    project, 'lib.rs', 'target', '--history', history,
  ]) as typeof ImpactResult.Type;
  assert.equal(report.analysis.state, 'ready');
  assert.deepEqual(report.analysis.callers.map(row => [row.name, row.line]), [['caller', 2]]);
  assert.deepEqual(report.analysis.tests.map(row => row.name), ['reaches_target']);
});
