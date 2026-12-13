import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import { identity } from '../src/schema.ts';
import { fixtureHost } from './fixtureHost.mjs';

export const path = 'src/lib.rs';
export const prompt = 'tracedecay recall ' + path;
const code = 'pub fn fixture() {}\n';
export const sha256 = value => createHash('sha256').update(value).digest('hex');

export async function setupContext(t, at) {
  const projectId = 'decisions';
  const host = await fixtureHost(t, projectId);
  const { run, threadCreated, infrastructure, Sink, Runtime, Domain, principal, environmentId } = host;
  const scope = { environmentId, projectId, threadId: 'reader' };
  const author = { ...scope, threadId: 'author' };
  const linkedAuthor = { ...scope, threadId: 'linked-author' };
  const now = at ?? threadCreated(scope).occurredAt;
  const checkout = await realpath(host.workspaceRoot);
  const linked = checkout + '-linked';
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: checkout,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  await writeFile(join(checkout, path), code);
  git('init', '-q', '-b', 'main', '--template=');
  git('add', path);
  git('commit', '-qm', 'Fixture project');
  git('worktree', 'add', '-q', '--detach', linked, 'HEAD');
  await run(Effect.gen(function* () {
    yield* host.createProjectAt(projectId, checkout);
    yield* (yield* Sink.EventSinkV2).write({
      events: [threadCreated(author), threadCreated(linkedAuthor, { worktreePath: linked }), threadCreated(scope)],
    });
  }), infrastructure);

  const save = (projectRevision, text, worktree = checkout) => Effect.gen(function* () {
    const runtime = yield* Runtime.FeatureRuntime;
    assert.equal(runtime.catalog[0].available, true);
    const id = 'decision-' + projectRevision;
    const saved = yield* (yield* Domain.DomainCommit).execute({
      ...identity, generation: runtime.catalog[0].generation, domainId: 'knowledge',
      scope: worktree === linked ? linkedAuthor : author,
      commandId: id, requestId: id, commandName: 'remember', commandVersion: '1',
      input: { path, digest: sha256(code), worktree: sha256(worktree), note: text, projectRevision },
    }, principal);
    return saved.value;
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
  const request = (id, text = prompt, message = {}, phase = 'start') => Effect.gen(function* () {
    const turn = {
      threadId: scope.threadId, projectId, messageId: 'message-' + id, runId: 'run-' + id,
      attemptId: 'attempt-' + id, providerThreadId: 'provider-reader', phase, text,
    };
    yield* writeMessage('event-' + id, turn, message);
    return { turn, budgetBytes: 65536, isCurrent: Effect.succeed(true) };
  });
  return { ...host, scope, save, request, writeMessage, checkout, linked, now };
}
