import assert from 'node:assert/strict';
import * as Effect from 'effect/Effect';
import { recordPrompt, recoveryHost, turnInput } from './deliveryRecoveryFixture.mjs';

async function interruptDelivery(root) {
  const host = await recoveryHost(undefined, root);
  const lost = turnInput('lost-ack');
  const crash = turnInput('crash');
  const unknown = new Error('The provider received the prompt but its acknowledgement was lost.');
  await host.run(Effect.gen(function* () {
    yield* host.seed;
    yield* host.write([host.message(lost.turn), host.message(crash.turn)]);
    const coordinator = yield* host.ContextCoordinator;
    const recordLost = recordPrompt(root, lost.turn);
    const failure = yield* coordinator.deliver(lost, context =>
      recordLost(context).pipe(Effect.andThen(Effect.fail(unknown))),
    () => 'uncertain').pipe(Effect.flip);
    assert.equal(failure, unknown);

    const recordCrash = recordPrompt(root, crash.turn);
    yield* coordinator.deliver(crash, context => recordCrash(context).pipe(
      Effect.andThen(Effect.callback(() => {
        // Keep the IPC channel open until the parent kills this process.
        process.once('disconnect', () => process.exit(1));
        process.send('provider-received');
      }))), () => 'uncertain');
  }));
}

assert.ok(process.send, 'The recovery worker requires an IPC parent');
assert.ok(process.argv[2], 'The recovery worker requires a temporary state root');
await interruptDelivery(process.argv[2]);
