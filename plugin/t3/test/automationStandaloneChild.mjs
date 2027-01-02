// A standalone automation process that dies mid-generation. It runs one
// explicit job whose paid request never returns and ignores cancellation,
// reports when the request is in flight, and waits to be killed. Its clock
// stands at 10 s, so its 900 ms lease lapses at 10.9 s however slow the machine is.
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { standaloneAutomationProgram } from '../src/standaloneAutomation.ts';

const [store, config, output] = process.argv.slice(2);
// Nothing else keeps a process with a stopped clock alive.
setInterval(() => {}, 60_000);
await Effect.runPromise(TestClock.setTime(10_000).pipe(
  Effect.andThen(standaloneAutomationProgram({
    store, config, output, owner: 'child', leaseTtlMs: 900,
    generators: {
      codex: {
        content: () => {
          process.stdout.write('dispatched\n');
          return new Promise(() => {});
        },
      },
    },
  }, { operation: 'run-job', jobId: 'nightly', expectedRunId: null })),
  Effect.provide(TestClock.layer()),
));
