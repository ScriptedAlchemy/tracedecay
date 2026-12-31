# Record a Bramblewick invocation locally

From the dashboard directory run `node scripts/bramblewick-index/index.mjs REPO program.json --addon ENGINE.node`. The addon defaults to `TRACEDECAY_ENGINE_ADDON`, and `bazel build //engine/node:addon` builds one. Use a local checkout with a commit and index the exact source Node will run, including any inline probes. The CLI reads tracked worktree files. Untracked sources are absent. The revision names HEAD, and `dirty` flags staged changes or differences between analyzed bytes and index blobs. A null flag means the comparison was incomplete. Check the file limitations for skipped paths.

Choose each probe’s `definition.id` and `blocks[].operations[].id` from the generated program. IDs depend on the enclosing definition, operation kind, source text, binding and occurrence. Inserting a different statement leaves other sites stable. Adding identical sites can shift their ordinals. Regenerate the index and review probe locations after edits or an indexer upgrade. Keep the IDs outside the indexed code to avoid changing the source they refer to.

## Run a test with explicit probes

This example assumes a local, trusted index, a checkout rooted at `repoRoot`, and a synchronous `host.refresh()` with one explicit return that yields a native Promise. Supply the chosen IDs from your test harness and set `BRAMBLEWICK_RECORD` to a new output path to opt in.

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRecorder } from './scripts/bramblewick-record/recorder.ts';

const output = process.env.BRAMBLEWICK_RECORD;
const recorder = output
  ? createRecorder(JSON.parse(readFileSync('program.json', 'utf8')), {
      probes: [{ definition: ids.definition, operation: ids.returnOperation }],
      readSource: path => readFileSync(join(repoRoot, path)),
    })
  : undefined;

const invocation = recorder?.begin(host, ids.definition);
const pending = host.refresh();
if (recorder && invocation) {
  recorder.observe(invocation, ids.returnOperation, { async: pending, outcome: 'return' });
}
const value = await pending;

if (recorder && output) await recorder.write(output);
```

Before accepting events, the recorder hashes the bytes returned by `readSource` for every SHA-256 source in the program, including files with no probes. A missing or changed source fails creation. Skipped Git index entries with `git:` digests have no tested bytes and are omitted from recording sources. Use the exact bytes supplied to the runtime. For a custom loader, supply its input buffers. The recorder cannot verify loaded modules, transformations or changes after this check.

Declare every installed probe once. Each event must match a declared definition and operation. A probe with no events means no observation was reported there. Unprobed operations have unknown execution. A possible throw edge from a protected call or constructor describes a static path only.

Pass the real host object to `begin` for each call. Keep the token for later probes in that invocation. `observe` can assign opaque IDs to state objects and native Promises. Each object retains its ID within a run. Elapsed timestamps use a monotonic clock in milliseconds. For a settlement, probe after the application’s existing `await` resolves or rejects and provide its operation ID, original Promise and `outcome: 'resolve'` or `outcome: 'reject'`.

The recorder keeps events in memory. `write` validates the recording and creates a new owner-only file. It refuses to overwrite an existing file. Import the result alongside the corresponding program. Import checks the revision, indexer and compiler versions, configuration, source digests, declared probes, operation ownership and internal consistency.

The recorder stores no application arguments, return values, error objects, state properties, Promise properties or compiler diagnostics. Probes do not wrap functions, attach Promise reactions or follow calls automatically. They rely on your instrumentation to report what ran.
