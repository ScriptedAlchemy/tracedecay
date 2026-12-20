// A standalone automation process that dies mid-generation. It runs one
// explicit job whose paid request never returns and ignores cancellation,
// reports when the request is in flight, and waits to be killed.
import { standaloneAutomation } from '../src/standaloneAutomation.ts';

const [store, config, output, leaseTtlMs] = process.argv.slice(2);
await standaloneAutomation({
  store, config, output, owner: 'child', leaseTtlMs: Number(leaseTtlMs),
  request: { operation: 'run-job', jobId: 'nightly', expectedRunId: null },
  generators: {
    codex: {
      content: () => {
        process.stdout.write('dispatched\n');
        return new Promise(() => {});
      },
    },
  },
});
