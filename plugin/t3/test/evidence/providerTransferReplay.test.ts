import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { threadKey } from '../../src/projection.ts';
import { fixtureHost, serverImports } from '../fixtureHost.mjs';

type Recorded = { type: string; payload: { fileName?: string } };
type Instance = { providerInstanceId: string };
type Snapshot = { thread: { projectId: string }; providerThreads: Instance[]; runs: Instance[] };
const primary = 'codex_primary';
const shadow = 'codex_shadow';

// T3's own orchestrator produces these records. Its scripted adapter contacts no provider. Both accounts share one
// provider home, so T3 restarts the live run and resumes the same provider thread under the other account.
async function transferredThread() {
  const { testkit } = serverImports();
  const { Provider, Story, Thread } = await testkit('story/Story');
  const { provideDeterministicTestRuntime } = await testkit('DeterministicRuntime');
  const selection = (instanceId: string) => ({ instanceId, model: 'gpt-5.4' });
  const account = { driver: 'codex', scriptResumeThread: true, continuationKey: 'codex:home:/shared', capabilities: {
    sessions: { supportsMultipleProviderThreadsPerSession: false, supportsModelSwitchInSession: false } } };
  const story = Story.make({ name: 'provider-transfer', defaultModel: selection(primary),
    providers: { [primary]: account, [shadow]: account } });
  const { [primary]: first, [shadow]: second } = story.providers;
  const threadId = Thread.ref('provider-transfer');
  const edit = (name: string) => Story.emit(Provider.turnItem(threadId, {
    id: 'edit-' + name, type: 'file_change', status: 'completed', fileName: `src/${name}.ts`, diffStr: 'private patch',
  }));
  const resumes = (provider: object & { resumeThread: unknown }, text: string) => [
    Story.call(provider.resumeThread, { threadId }), Story.succeed(provider.resumeThread),
    ...Story.turnStarts(threadId, text, { provider }),
  ];
  let events: Recorded[] | undefined, projection: Snapshot | undefined;
  await Effect.runPromise(provideDeterministicTestRuntime(story(
    Story.when(Thread.create(threadId)),
    Story.when(Thread.send(threadId, 'first')),
    Story.turnStarts(threadId, 'first', { provider: first }),
    Story.emit(Provider.turnItem(threadId, {
      id: 'compact-before-switch', type: 'compaction', status: 'completed', driver: null, summary: 'private summary',
    })),
    edit('replaced'),
    Story.when(Thread.restart(threadId, 'second', { modelSelection: selection(shadow) })),
    Story.turnInterrupts(threadId, { provider: first }),
    resumes(second, 'second'),
    edit('transferred'),
    Story.emit(Provider.turnCompleted(threadId)),
    Story.when(Thread.send(threadId, 'third', { modelSelection: selection(primary) })),
    resumes(first, 'third'),
    edit('returned'),
    Story.emit(Provider.turnCompleted(threadId)),
    Story.projection(threadId, (value: Snapshot) => { projection = value; }),
    Story.events(threadId, (value: Recorded[]) => { events = value; }),
  )));
  assert.ok(events && projection);
  return { threadId, events, projection };
}

test.skipIf(!process.env.T3_ROOT)('a worker that was stopped during provider transfers names the earlier provider only where T3 recorded it',
  { timeout: 120_000 }, async t => {
    const { threadId, events, projection } = await transferredThread();
    // Neither of T3's current labels can stand in for the author of an earlier edit.
    assert.deepEqual(projection.providerThreads.map(row => row.providerInstanceId), [primary]);
    assert.deepEqual(projection.runs.map(row => row.providerInstanceId), [shadow, primary]);

    const host = await fixtureHost(t, projection.thread.projectId);
    const write = (events: Recorded[]) => Effect.gen(function* () {
      return yield* (yield* host.Sink.EventSinkV2).write({ events });
    });
    const edits = (count: number, provider: string) => Effect.gen(function* () {
      const deadline = performance.now() + 30_000;
      while (true) {
        const { outcome } = yield* host.readRoster();
        const thread = 'threads' in outcome ? outcome.threads.find(row => row.threadId === threadId) : undefined;
        const actor = thread?.actors
          .find(row => row.id === threadKey(threadId));
        const files = actor?.files?.filter(row => row.kind === 'file_change') ?? [];
        if (outcome.status === 'complete' && actor?.provider === provider && files.length === count) {
          assert.doesNotMatch(JSON.stringify(outcome), /private patch|private summary/);
          assert.equal(thread?.compaction?.status, 'completed');
          assert.ok(thread?.compaction);
          return { actor, compaction: thread.compaction, files: new Map(files.map(row => [row.path, row])) };
        }
        if (performance.now() > deadline) assert.fail('The roster never showed the edits: ' + JSON.stringify(outcome).slice(0, 2000));
        yield* Effect.sleep('50 millis');
      }
    });

    const transfer = events.findIndex(event => event.type === 'thread.provider-switched');
    const resumed = events.findIndex(event => event.type === 'turn-item.updated' && event.payload.fileName === 'src/transferred.ts');
    assert.ok(transfer > 0 && resumed > transfer);
    const before = await host.run(Effect.gen(function* () {
      yield* host.createProject;
      yield* write(events.slice(0, transfer));
      return yield* edits(1, primary);
    }));
    assert.equal(before.compaction.provider, undefined);
    assert.ok(!Object.hasOwn(before.files.get('src/replaced.ts') ?? assert.fail(), 'provider'));

    // T3 can stop after it records the transfer and before the new provider does any work.
    await host.run(write(events.slice(transfer, resumed)), host.infrastructure);
    const interrupted = await host.run(edits(1, shadow));
    assert.equal(interrupted.compaction.provider, undefined);
    assert.equal(interrupted.files.get('src/replaced.ts')?.provider, null);

    await host.run(write(events.slice(resumed)), host.infrastructure);
    const { files, compaction } = await host.run(edits(3, primary));
    assert.deepEqual(compaction, interrupted.compaction, 'returning to the account does not prove the original attempt');
    // T3 kept the run but replaced this attempt, and its evidence does not say which account the attempt used.
    assert.equal(files.get('src/replaced.ts')?.provider, null);
    assert.equal(files.get('src/transferred.ts')?.provider, shadow);
    assert.ok(!Object.hasOwn(files.get('src/returned.ts') ?? assert.fail(), 'provider'));
    const replaced = files.get('src/replaced.ts'), original = before.files.get('src/replaced.ts');
    assert.ok(replaced && original);
    assert.equal(replaced.id, original.id);
  });
