import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { recall } from '../../src/release.ts';
import { identity } from '../../src/schema.ts';
import { sha256 } from '../contextFixture.mjs';
import { linkedNote, note, providerJournal, recordPrompt, recoveryHost, turnInput } from '../deliveryRecoveryFixture.mjs';

const options = { timeout: 30000 };

type Input = ReturnType<typeof turnInput>;
type Receipt = {
  messageId: string; attemptId: string; status: string; contributorId: string;
  sources: { sourceId: string; sourceRevision: string }[];
};

async function crashAfterProviderConsumption(root: string, signal: AbortSignal) {
  const child = fork(fileURLToPath(new URL('../deliveryRecoveryChild.mjs', import.meta.url)), [root],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const [ready] = await Promise.race([
      once(child, 'message', { signal }),
      exited.then(([code, killedBy]) => assert.fail('Child exited before provider consumption: ' + (code ?? killedBy))),
    ]);
    assert.equal(ready, 'provider-received');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }
  assert.deepEqual(await exited, [null, 'SIGKILL']);
}

test.skipIf(!process.env.T3_ROOT)('recall survives a lost acknowledgement and host loss without resending the original context', { timeout: options.timeout }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'tracedecay-delivery-recovery-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  // Import the server while the sender runs. No database opens here until the child is dead.
  const [host] = await Promise.all([recoveryHost(t, root), crashAfterProviderConsumption(root, t.signal)]);
  const requests: [Input, Input] = [turnInput('lost-ack'), turnInput('crash')];
  const replacements = requests.map(input => ({ ...input, turn: {
    ...input.turn, attemptId: 'retry-' + input.turn.attemptId, providerThreadId: 'replacement-provider',
  } }));
  const moved = turnInput('moved');
  const sibling = turnInput('sibling', 'other-thread');
  const siblingScope = { ...host.scope, threadId: sibling.turn.threadId };

  for (const enabled of [false, true]) {
    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      assert.equal(runtime.catalog[0].available, enabled);
      const coordinator = yield* host.ContextCoordinator;
      const store = yield* host.ContextDeliveryStore;
      const send = (input: Input) => coordinator.deliver(input, recordPrompt(root, input.turn), () => 'uncertain');
      const history = (scope: typeof host.scope, input: Input) => store.query(scope, identity.pluginId, { messageId: input.turn.messageId });
      for (const input of requests) {
        const page = yield* history(host.scope, input);
        assert.equal(page.coverage, 'unknown');
        assert.equal(page.items.length, 1);
        const [{ receipt }]: [{ receipt: Receipt }] = page.items;
        assert.equal(receipt.messageId, input.turn.messageId);
        assert.equal(receipt.attemptId, input.turn.attemptId);
        assert.equal(receipt.status, 'uncertain');
        assert.equal(receipt.contributorId, recall.localId);
        assert.deepEqual(receipt.sources.map((source: Receipt['sources'][number]) => source.sourceId), ['decisions/1']);
        assert.ok(receipt.sources[0]?.sourceRevision.endsWith(':' + sha256(host.workspaceRoot)));
        assert.ok(!JSON.stringify(page).includes(note));
        assert.equal((yield* coordinator.checkReplay(input.turn).pipe(Effect.flip)).reason, 'uncertain');
        assert.equal((yield* send(input).pipe(Effect.flip)).reason, 'uncertain');
      }
      if (!enabled) return;

      for (const replacement of replacements) {
        yield* host.retry(replacement.turn);
        yield* coordinator.checkReplay(replacement.turn);
        yield* send(replacement);
      }

      yield* host.write([
        { ...host.reader, id: 'change-reader-checkout', type: 'thread.metadata-updated',
          payload: { ...host.reader.payload, worktreePath: host.linked } },
        host.threadCreated(siblingScope),
      ]);
      yield* host.start(moved.turn);
      yield* host.start(sibling.turn);
      const recovered = { ...requests[1], turn: { ...requests[1].turn, providerThreadId: 'replacement-provider' } };
      assert.equal((yield* send(recovered).pipe(Effect.flip)).reason, 'uncertain');
      yield* send(moved);
      yield* send(sibling);
      const movedHistory = yield* history(host.scope, moved);
      assert.equal(movedHistory.items.length, 1);
      const [{ receipt: movedReceipt }]: [{ receipt: Receipt }] = movedHistory.items;
      assert.equal(movedReceipt.status, 'accepted');
      assert.deepEqual(movedReceipt.sources.map(source => source.sourceId), ['decisions/2']);
      assert.ok(movedReceipt.sources[0]?.sourceRevision.endsWith(':' + sha256(host.linked)));
      assert.deepEqual((yield* history(siblingScope, requests[1])).items, []);
      const siblingHistory = yield* history(siblingScope, sibling);
      assert.deepEqual(siblingHistory.items.map(({ receipt }: { receipt: Receipt }) => receipt.status), ['accepted']);
    }), enabled ? host.selected : host.disabled);
  }

  const sent = (await readFile(providerJournal(root), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(sent.map(({ context, ...turn }) => turn),
    [...requests, ...replacements, moved, sibling].map(({ turn: { threadId, messageId, attemptId, text } }) =>
      ({ threadId, messageId, attemptId, text })));
  assert.deepEqual(sent.map(({ context }) => context ? JSON.parse(context.split('\n').at(-1)).note : ''),
    [note, note, '', '', linkedNote, note]);
});
