import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Option from 'effect/Option';
import * as SqlClient from 'effect/sql/SqlClient';
import { Decision, decisions, remember } from '../src/impact.ts';
import { decisionKey } from '../src/impactHost.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { retryTurn, userMessage, writeTurn } from './contextTurn.mjs';
import { currentFixtureHost, fixtureHost } from './fixtureHost.mjs';

export const path = 'src/lib.rs';
export const prompt = 'tracedecay recall ' + path;
const code = 'pub fn fixture() {}\n';
export const sha256 = value => createHash('sha256').update(value).digest('hex');

export async function setupContext(t, at, { source, aliased = false, root, phase = 0 } = {}) {
  const projectId = 'decisions';
  const host = source ? await fixtureHost(t, projectId, undefined, root) : await currentFixtureHost(t, projectId, root);
  const { run, threadCreated, infrastructure, Sink, Runtime, Domain, principal, environmentId } = host;
  const scope = { environmentId, projectId, threadId: 'reader' };
  const author = { ...scope, threadId: 'author' };
  const linkedAuthor = { ...scope, threadId: 'linked-author' };
  const now = at ?? threadCreated(scope).occurredAt;
  const checkout = await realpath(host.workspaceRoot);
  const linked = checkout + '-linked';
  const alias = checkout + '-alias';
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: checkout,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (phase === 0) {
    await writeFile(join(checkout, path), code);
    git('init', '-q', '-b', 'main', '--template=');
    git('add', path);
    git('commit', '-qm', 'Fixture project');
    git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
    if (aliased) await symlink(checkout, alias, 'junction');
    await run(Effect.gen(function* () {
      yield* host.createProjectAt(projectId, aliased ? alias : checkout);
      yield* (yield* Sink.EventSinkV2).write({
        events: [threadCreated(author), threadCreated(linkedAuthor, { worktreePath: linked }), threadCreated(scope)],
      });
    }), infrastructure);
  }

  let runContext = run;
  if (source) {
    const release = traceDecayRelease('http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json', host.resources);
    const featurePlugin = {
      ...source,
      projectWorkers: source.projectWorkers.map((worker, index) => ({
        ...worker, declaration: release.projectWorkers[index],
      })),
    };
    const dist = process.env.TD_BUILD_DIST ?? resolve(import.meta.dirname, '../dist');
    const services = Runtime.layerFromSelection({ format: 1, plugins: [{ enabled: true, release }] },
      async () => ({ featurePlugin })).pipe(
        Layer.provide(Layer.succeed(Runtime.FeatureResourceRoots, new Map([[release.pluginId, join(dist, 'resources')]]))),
        Layer.provideMerge(infrastructure),
      );
    runContext = (program, provided = services) => run(program, provided);
  }

  const save = (projectRevision, text, worktree = checkout) => Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    assert.equal(runtime.catalog[0].available, true);
    const id = 'decision-' + projectRevision;
    const scope = worktree === linked ? linkedAuthor : author;
    const saved = yield* (yield* Domain.DomainCommit).execute({
      ...identity, generation: runtime.catalog[0].generation, domainId: 'knowledge',
      scope, commandId: id, requestId: id, commandName: remember.localId, commandVersion: remember.version,
      input: { path, digest: sha256(code), worktree: sha256(worktree), note: text, projectRevision },
    }, principal);
    assert.deepEqual(saved.value, { decisionRevision: projectRevision + 1 });
    // A change made by isCurrent is still inside the host's final transaction. The isolated
    // impact operation cannot see that write until commit. Read its exact collection key here.
    const sql = yield* SqlClient.SqlClient;
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      const { reader } = (yield* host.Storage.FeatureProjectStorageStore).bind({
        pluginId: identity.pluginId, environmentId, isCurrent: () => true,
        collections: [{ declaration: decisions, schema: Decision, migrations: [] }],
      });
      const revision = saved.value.decisionRevision;
      const stored = yield* reader.read(decisions.localId, decisionKey(path, revision)).pipe(
        Effect.provideService(FeatureServiceInvocation, {
          scope: { type: 'thread', ...scope }, principal: { sessionId: principal.sessionId },
          pluginId: identity.pluginId, consumerPluginId: identity.pluginId,
        }),
      );
      assert.equal(stored.revision, revision);
      const { authoredAt, ...value } = stored.record.value;
      assert.ok(Number.isFinite(Date.parse(authoredAt)));
      assert.deepEqual(value, { path, revision, threadId: scope.threadId, digest: sha256(code),
        worktree: sha256(worktree), note: text });
      return stored.record.value;
    }
    const impact = yield* host.inspectImpact(scope, { path });
    const decision = impact.decisions.find(({ revision }) => revision === saved.value.decisionRevision);
    assert.ok(decision);
    const { source: _source, ...persisted } = decision;
    return persisted;
  });
  const writeMessage = (id, turn, message) => Effect.gen(function* () {
    yield* (yield* Sink.EventSinkV2).write({ events: [userMessage(turn, now, message, id)] });
  });
  const retry = turn => retryTurn(host, turn, now);
  const request = (id, text = prompt, message = {}, phase = 'start', target = scope) => Effect.gen(function* () {
    const turn = {
      threadId: target.threadId, projectId: target.projectId, messageId: 'message-' + id, runId: 'run-' + id,
      attemptId: 'attempt-' + id, providerThreadId: 'provider-' + target.threadId, phase, text,
    };
    yield* writeTurn(host, turn, now, message);
    return { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
  });
  return { ...host, run: runContext, scope, linkedAuthor, save, request, retry, writeMessage, checkout, linked, alias, now };
}
