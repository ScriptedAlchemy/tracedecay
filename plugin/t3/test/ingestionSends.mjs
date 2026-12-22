import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { Decision, decisions } from '../src/impact.ts';
import { decisionKey } from '../src/impactHost.ts';
import { identity } from '../src/schema.ts';
import { path, sha256 } from './contextFixture.mjs';
import { retryTurn, writeTurn } from './contextTurn.mjs';
import { note, providerJournal, recordPrompt, turnInput } from './deliveryRecoveryFixture.mjs';

// Send prompts through T3's context coordinator to a journal that stands in for
// the provider. Each message is sent, replayed as the same attempt and retried as
// a new one. Only the first may carry the saved decision.
export async function contextSends({ host, execute, scope, write, root, repo, phase }) {
  const reader = scope('reader');
  const event = host.threadCreated(reader);
  const at = event.occurredAt;
  const source = await readFile(join(repo, path));
  if (!phase) await execute(Effect.gen(function* () {
    yield* write([event]);
    const stores = yield* host.Storage.FeatureProjectStorageStore;
    const binding = stores.bind({ ...identity, environmentId: reader.environmentId,
      collections: [{ declaration: decisions, schema: Decision, migrations: [] }], isCurrent: () => true });
    yield* binding.compileWrites([{ collectionId: decisions.localId, mutationId: 'seed', expectedRevision: 0,
      changes: [{ type: 'put', key: decisionKey(path, 1), value: { path, note, threadId: reader.threadId,
        digest: sha256(source), worktree: sha256(repo), revision: 1, authoredAt: DateTime.formatIso(at) } }],
    }], { scope: reader, commandId: 'seed', source: { type: 'command', sessionId: 'fixture', domainId: 'knowledge' },
      isCurrent: () => true });
  }));
  const turnFor = id => {
    const input = turnInput(id);
    return { ...input, turn: { ...input.turn, projectId: reader.projectId } };
  };
  const refusal = turn => Effect.flatMap(host.ContextCoordinator, coordinator =>
    coordinator.checkReplay(turn).pipe(Effect.flip, Effect.map(error => error.reason)));
  return {
    // `lost` drops the provider's acknowledgement after the prompt left.
    send: (id, lost) => execute(Effect.gen(function* () {
      const input = turnFor(id);
      const coordinator = yield* host.ContextCoordinator;
      yield* writeTurn(host, input.turn, at);
      const failure = new Error('The provider acknowledgement was lost.');
      const record = recordPrompt(root, input.turn);
      const sent = coordinator.deliver(input, lost
        ? context => record(context).pipe(Effect.andThen(Effect.fail(failure))) : record, () => 'uncertain');
      if (lost) assert.equal(yield* sent.pipe(Effect.flip), failure);
      else yield* sent;
      assert.equal(yield* refusal(input.turn), lost ? 'uncertain' : 'already-delivered');
      const turn = { ...input.turn, attemptId: 'retry-' + input.turn.attemptId, providerThreadId: 'replacement' };
      yield* retryTurn(host, turn, at);
      yield* coordinator.deliver({ ...input, turn }, recordPrompt(root, turn), () => 'uncertain');
    })),
    refusal: id => execute(refusal(turnFor(id).turn)),
    // Read the provider's side, so a send the host forgot still counts.
    async journal() {
      const sent = (await readFile(providerJournal(root), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
      const repeats = keys => keys.length - new Set(keys).size;
      return { prompts: sent.length, withContext: sent.filter(row => row.context).length,
        repeatedAttempts: repeats(sent.map(row => row.attemptId)),
        repeatedContext: repeats(sent.filter(row => row.context).map(row => row.messageId)) };
    },
  };
}
