import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as Effect from 'effect/Effect';
import { Decision, decisions } from '../src/impact.ts';
import { decisionKey } from '../src/impactHost.ts';
import { identity } from '../src/schema.ts';
import { currentFixtureHost } from './fixtureHost.mjs';

if (import.meta.main) {
  assert.ok(process.send, 'Expected the parent citation test');
  const [root, projectId] = process.argv.slice(2);
  const [host, [state]] = await Promise.all([
    currentFixtureHost(undefined, projectId, root), once(process, 'message'),
  ]);
  const projectRevision = await verifyReopenedCitation(host, state);
  process.send({ projectRevision });
}

export function verifyReopenedCitation(host, { originalCommand, saved, first, linked }) {
  const { scope: main, input: { path } } = originalCommand;
  const inspect = scope => host.inspectImpact(scope, { path });
  return host.run(Effect.gen(function* () {
    const runtime = yield* host.Runtime.FeatureRuntime;
    const commits = yield* host.Domain.DomainCommit;
    const requestId = 'retry-verified-citation';
    const replay = yield* commits.execute({ ...originalCommand, requestId }, host.principal);
    assert.deepEqual(replay, { ...saved, requestId, replayed: true });
    const changedScope = yield* commits.execute({ ...originalCommand, scope: linked }, host.principal).pipe(Effect.flip);
    assert.equal(changedScope.code, 'command-conflict');
    const changedNote = yield* commits.execute({ ...originalCommand, requestId,
      input: { ...originalCommand.input, note: 'Different note' },
    }, host.principal).pipe(Effect.flip);
    assert.equal(changedNote.code, 'command-conflict');
    const reopened = yield* inspect(main);
    assert.equal(reopened.projectRevision, 1);
    assert.deepEqual(reopened.decisions, [{ ...first, source: 'changed' }]);

    const { digest, worktree } = reopened.analysis;
    const freshCommand = { ...originalCommand, generation: runtime.catalog[0].generation,
      commandId: 'updated-citation', requestId: 'updated-citation',
      input: { path, digest, worktree, projectRevision: reopened.projectRevision, note: 'updated-citation' } };
    const updated = yield* commits.execute(freshCommand, host.principal);
    assert.deepEqual(updated.value, { decisionRevision: 2 });
    const latest = yield* inspect(main);
    assert.equal(latest.projectRevision, 2);
    const [second] = latest.decisions;
    assert.equal(second.revision, updated.value.decisionRevision);
    assert.equal(second.note, freshCommand.input.note);
    assert.equal(second.source, 'matching');
    assert.deepEqual(latest.decisions, [second, { ...first, source: 'changed' }]);

    const storage = (yield* host.Storage.FeatureProjectStorageStore).bind({
      pluginId: identity.pluginId, environmentId: host.environmentId, isCurrent: () => true,
      collections: [{ declaration: decisions, schema: Decision, migrations: [] }],
    });
    yield* storage.compileWrites([{
      collectionId: decisions.localId, mutationId: 'remove-fixture-decision', expectedRevision: latest.projectRevision,
      changes: [{ type: 'delete', key: decisionKey(path, first.revision) }],
    }], { scope: main, commandId: 'remove-fixture-decision', isCurrent: () => true,
      source: { type: 'command', domainId: 'knowledge', sessionId: host.principal.sessionId } });
    const afterRemoval = yield* commits.execute({ ...originalCommand, requestId: 'retry-after-removal' }, host.principal);
    assert.deepEqual(afterRemoval, { ...saved, requestId: 'retry-after-removal', replayed: true });
    const remaining = yield* inspect(main);
    assert.equal(remaining.projectRevision, 3);
    assert.deepEqual(remaining.decisions, [second]);
    return remaining.projectRevision;
  }));
}
