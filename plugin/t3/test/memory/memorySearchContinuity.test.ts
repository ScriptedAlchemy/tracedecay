import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { PluginOperationError } from '@t3tools/contracts';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { factsDomain, saveFact, searchMemory } from '../../src/facts/definition.ts';
import { identity } from '../../src/schema.ts';
import { projectSummaryHost } from '../projectSummaryFixture.mjs';

test.skipIf(!process.env.T3_ROOT)('a fact saved by another thread invalidates the previous memory continuation', { timeout: 60_000 }, async t => {
  const app = await projectSummaryHost(t, 'memory-search-continuation');
  const short = 'ledger postgres';
  const repeated = 'ledger postgres postgres postgres';
  const long = short + ' content'.repeat(40);
  const save = (statement: string, memoryRevision: number) => Effect.gen(function* () {
    const { catalog } = yield* app.host.Runtime.FeatureRuntime;
    const commandId = 'save-' + memoryRevision;
    yield* (yield* app.host.Domain.DomainCommit).execute({
      ...identity, generation: catalog[0].generation, scope: app.thread('writer'), domainId: factsDomain.localId,
      requestId: commandId, commandId, commandName: saveFact.localId, commandVersion: saveFact.version,
      input: { kind: 'note', statement, memoryRevision },
    }, app.host.principal);
  });
  await app.run(Effect.gen(function* () {
    yield* app.start('reader', 'writer');
    yield* save(short, 0);
    yield* save(repeated, 1);
    const search = (input: typeof searchMemory.input.Type) => app.invoke(searchMemory, app.thread('reader'), { query: 'ledger postgres', limit: 1, ...input });
    const first = yield* search({});
    assert.deepEqual(first.items.map(row => row.text), [short]);
    assert.ok(first.next);
    const continued = yield* search({ cursor: first.next });
    assert.deepEqual(continued.items.map(row => row.text), [repeated]);
    assert.equal(continued.next, null);

    yield* save(long, 2);
    const stale = yield* search({ cursor: first.next }).pipe(Effect.match({
      onFailure: error => {
        assert.ok(error instanceof PluginOperationError);
        assert.equal(error.code, 'plugin-error');
        return Schema.decodeUnknownSync(FeatureProjectStorageError)(error.pluginError).reason;
      },
      onSuccess: result => result.items.map(row => row.text),
    }));
    assert.equal(stale, 'conflict');
    const restarted = yield* search({ limit: 3 });
    assert.deepEqual(restarted.items.map(row => row.text), [repeated, short, long]);
  }));
});
