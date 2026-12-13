# In-process Node code engine

Build the addon and run its conformance test from the TraceDecay root.

```sh
bazel build //crates/tracedecay-engine-node:addon
TRACEDECAY_ENGINE_ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node node --test crates/tracedecay-engine-node/tests/conformance.cjs
```

Load the built `.node` file with `require` or `createRequire`. Each engine owns one project and worktree scope.

```js
const { CodeEngine } = require('./bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
const engine = new CodeEngine('example.project', 'example.worktree');

async function run() {
  try {
    await engine.index([
      { path: 'src/lib.rs', source: 'pub fn target() {}' },
    ]);
    return await engine.impact('src/lib.rs', 'target');
  } finally {
    engine.close();
  }
}

run().then(console.log, error => {
  console.error(error);
  process.exitCode = 1;
});
```

- `index(files, headCommit?)` resolves to `{ generation, headCommit?, coverage }`. Supply the complete source roster for the scope you want to query, including saved edits. Paths are canonical repository-relative logical paths. The optional caller-provided HEAD labels the snapshot and can stay fixed across edits. The addon admits up to 512 rows, 1 MiB of UTF-8 per file, and 8 MiB of UTF-8 source total. A roster with zero admissible sources rejects.
- `indexRetained(files, retained, headCommit?)` accepts new or changed source bodies in `files`. Each `retained` row supplies a path and its original checkout digest in `sha256:<hex>` format. Together these lists specify the next roster. A retained row must match the active generation of this engine. Omitting a path drops it from the roster. The same size and file limits apply to both lists together.
- `impact(path, symbol?)` resolves to `{ generation, path, sourceDigest?, selection, symbols, callers, tests, coverage }`. Each entry in the three result lists has `{ path, name, line }` with a one-based declaration line. `sourceDigest` hashes the sanitized file bytes. Selection is `file`, `symbol`, `symbol_not_found`, `symbol_ambiguous`, or `file_not_indexed`. The engine retains the decoded sealed generation across reads. Callers come from direct canonical call edges. Tests come from the canonical conservative dependency attribution, which can follow multiple edges.
- Coverage is `partial` for the supplied roster with static-candidate relation semantics. Counters show indexed, partial, unsupported, and privacy-withheld files, plus canonical edge abstentions. `testProviderState` reports the production attribution state within that scope. For a dense snapshot, `testAttributionLimited` identifies when the potential test-to-symbol pairs exceed the work budget and test attribution is unavailable. `resultLimitReached` flags any result list truncated at 256 entries.
- `cancel()` returns true when it accepts a cancellation request for active work. The rejected rebuild leaves the previous generation available. An instance accepts one asynchronous job at a time, with a 30-second cooperative work budget. The native boundary throws synchronously for invalid inputs, busy or closed instances, and rejects the promise for worker failures.
- `close()` is idempotent. It cancels active work cooperatively and refuses new jobs. Each successful index replaces the previous generation in memory. The caller supplies source discovery and the optional HEAD label. Restarting the process requires indexing the roster again.

Updates build privately over the active sealed generation after the canonical code-index compatibility check. Unchanged snapshot rows reuse their sealed extraction artifacts; the canonical planner decides whether graph and index pages can carry forward or must be rebuilt. This also applies when callers supply all source bodies through `index`. Changed files still parse through the current extraction kernel; the addon does not retain mutable Tree-sitter edit state between jobs.

The active store holds one manifest and its bounded physical pack roster. A candidate shares immutable parent payloads, then drops superseded store history before it can replace the active generation. Decoded query state and the sealed store become visible together only after the job's final cancellation check. Failed or cancelled candidates leave the incumbent intact, and closing the engine releases its retained generation and packs.

## Project memory

The addon also exports `rankBatch(query, tokens, candidates, now, signal?)`. This stateless function takes a query string and its search tokens, prepares one MAP-C query vector, and returns a promise for evidence in candidate order. It shares the encoder and scoring primitives with project-memory fact search. The caller supplies the lexical scores, candidate data and clock. Ranking opens no store.

Each candidate has `content: string`, `entities: string[]` and numeric `fts`, `jaccard`, `trust`, `updatedAt` and `retrievalCount` fields. Both `updatedAt` and `now` use milliseconds. All numbers must be finite and retrieval counts must be nonnegative safe integers. Each result contains `rawCosine`, `holographic`, `decay`, `reinforcement`, `score` and `scoreMillionths`.

A batch admits 32 candidates, 64 tokens or entities per text, 16 KiB of UTF-8 per text including its tokens or entities, and 128 KiB total including the query. Invalid inputs and a third outstanding batch throw synchronously. A batch runs on the Node worker pool with the same cooperative 30-second budget as indexing. Pass an optional `AbortSignal` to cancel pending work.
