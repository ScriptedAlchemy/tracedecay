import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '@rstest/core';
import { rstestArgs } from '../rstestProcess.ts';
import { promisify } from 'node:util';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as Schedule from 'effect/Schedule';
import { sharedRegions } from '../../../../dashboard/src/workspaces/agents/squad/village/worldPlan.ts';
import { identity } from '../../src/schema.ts';
import { fixtureHost } from '../fixtureHost.mjs';

type Host = Awaited<ReturnType<typeof fixtureHost>>;

async function checkout(root: string) {
  await mkdir(root, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q', '-b', 'main');
  await writeFile(join(root, 'a.ts'), '');
  git('add', '-A');
  git('commit', '-qm', 'start');
}
let requests = 0;
const land = (host: Host, projectId: string, times = 80) => Effect.gen(function* () {
  const runtime = yield* host.Runtime.FeatureRuntime;
  return (yield* runtime.invoke({ ...identity, generation: runtime.catalog[0].generation, operationId: 'project-land', operationVersion: '1',
    requestId: 'land-' + ++requests, deadlineMs: 30000, scope: { type: 'project', environmentId: host.environmentId, projectId }, input: {} }, host.principal)).value;
}).pipe(Effect.retry({ times, schedule: Schedule.spaced('250 millis') }));
const setArchived = (host: Host, projectId: string, archived: boolean) => Effect.gen(function* () {
  const sink = yield* host.Sink.EventSinkV2, at = DateTime.makeUnsafe('2026-12-02T00:00:00Z'), iso = DateTime.formatIso(at);
  const commandId = (archived ? 'archive-' : 'return-') + projectId;
  yield* sink.commitProjectCommand({ commandId, projectId, commandType: 'project.meta.update', acceptedAt: at,
    event: { eventId: commandId, aggregateKind: 'project', aggregateId: projectId, commandId, causationEventId: null, correlationId: null, metadata: {},
      occurredAt: iso, type: 'project.meta-updated', payload: { projectId, archivedAt: archived ? iso : null, updatedAt: iso } } });
});
const running = (host: Host, projectId: string) => Effect.gen(function* () {
  const workers = yield* host.Workers.FeatureProjectWorkers;
  const statuses: { projectId: string; status: string; workerId: string }[] = workers.statuses();
  return statuses.filter(row => row.projectId === projectId && row.status === 'running').map(row => row.workerId).sort();
});

const restarted = 'after a restart T3 still keeps new projects off the land of archived ones';
if (!process.env.TD_ARCHIVED_RESTART) test.skipIf(!process.env.T3_ROOT)('a project added while others are archived never moves, in T3’s plugin host across a restart', { timeout: 340000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-archived-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host')), beta = join(root, 'beta');
  for (const path of [host.workspaceRoot, beta, join(root, 'gamma')]) await checkout(path);
  await host.run(host.createProject.pipe(Effect.andThen(host.createProjectAt('beta', beta))), host.infrastructure);
  const before = await host.run(Effect.gen(function* () { return { alpha: yield* land(host, 'alpha'), beta: yield* land(host, 'beta') }; }));
  await host.run(setArchived(host, 'alpha', true).pipe(Effect.andThen(setArchived(host, 'beta', true))), host.infrastructure);
  // The land registry lives as long as its process, so only another one has forgotten them.
  await promisify(execFile)(process.execPath,
    rstestArgs(import.meta.filename),
    { env: { ...process.env, TD_TEST_CASE: restarted, TD_ARCHIVED_RESTART: JSON.stringify({ root, before }) }, signal: t.signal, maxBuffer: 1 << 26 })
    .catch(error => assert.fail(`${error.stdout}\n${error.stderr}`));
});

if (process.env.TD_ARCHIVED_RESTART) test(restarted, { timeout: 170000 }, async t => {
  const { root, before } = JSON.parse(process.env.TD_ARCHIVED_RESTART!);
  const host = await fixtureHost(t, 'alpha', undefined, join(root, 'host'));
  await host.run(Effect.gen(function* () {
    yield* host.createProjectAt('gamma', join(root, 'gamma'));
    const gamma = yield* land(host, 'gamma');
    assert.equal(sharedRegions([...Object.entries(before), ['gamma', gamma]]).land.size, 3, 'The new project stands beside the archived ones');
    // T3 runs nothing but the announcing worker for them, and nobody can visit them.
    for (const id of ['alpha', 'beta']) {
      assert.deepEqual(yield* running(host, id), ['land'], id);
      assert.equal((yield* Effect.result(land(host, id, 0)))._tag, 'Failure', id);
    }
    assert.deepEqual(yield* running(host, 'gamma'), ['land', 'project']);
    for (const id of ['alpha', 'beta']) yield* setArchived(host, id, false);
    for (const id of ['alpha', 'beta']) assert.deepEqual(yield* land(host, id), before[id], id);
    assert.deepEqual(yield* land(host, 'gamma'), gamma, 'Its buildings stay when the others come back');
  }));
});
