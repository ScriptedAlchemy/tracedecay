import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { remember } from '../src/impact.ts';
import { traceDecayRelease } from '../src/release.ts';
import { identity } from '../src/schema.ts';
import { currentFixtureHost, fixtureHost } from './fixtureHost.mjs';

export const path = 'src/lib.rs';
export const prompt = 'tracedecay recall ' + path;
const code = 'pub fn fixture() {}\n';
export const sha256 = value => createHash('sha256').update(value).digest('hex');

export async function setupContext(t, at, { source, aliased = false } = {}) {
  const projectId = 'decisions';
  const host = source ? await fixtureHost(t, projectId) : await currentFixtureHost(t, projectId);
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

  let runContext = run;
  if (source) {
    const release = traceDecayRelease('http://127.0.0.1/mf-manifest.json', '/federation/tracedecay/mf-manifest.json', host.resources);
    const featurePlugin = {
      ...source,
      projectWorkers: source.projectWorkers.map((worker, index) => ({
        ...worker, declaration: release.projectWorkers[index],
      })),
    };
    const selected = Runtime.layerFromSelectionWithDomains({ format: 1, plugins: [{ enabled: true, release }] },
      async () => ({ featurePlugin })).pipe(Layer.provideMerge(infrastructure));
    const services = Domain.layer.pipe(Layer.provideMerge(selected));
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
    const impact = yield* host.inspectImpact(scope, { path });
    const decision = impact.decisions.find(({ revision }) => revision === saved.value.decisionRevision);
    assert.ok(decision);
    const { source: _source, ...persisted } = decision;
    return persisted;
  });
  const writeMessage = (id, turn, message) => Effect.gen(function* () {
    yield* (yield* Sink.EventSinkV2).write({ events: [{
      type: 'message.updated', id, threadId: turn.threadId, occurredAt: now,
      payload: {
        id: turn.messageId, threadId: turn.threadId, runId: turn.runId, nodeId: null,
        createdBy: 'user', creationSource: 'web', role: 'user', text: turn.text, streaming: false,
        attachments: [], createdAt: now, updatedAt: now, ...message,
      },
    }] });
  });
  const request = (id, text = prompt, message = {}, phase = 'start', target = scope) => Effect.gen(function* () {
    const turn = {
      threadId: target.threadId, projectId: target.projectId, messageId: 'message-' + id, runId: 'run-' + id,
      attemptId: 'attempt-' + id, providerThreadId: 'provider-reader', phase, text,
    };
    yield* writeMessage('event-' + id, turn, message);
    return { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
  });
  return { ...host, run: runContext, scope, linkedAuthor, save, request, writeMessage, checkout, linked, alias, now };
}
