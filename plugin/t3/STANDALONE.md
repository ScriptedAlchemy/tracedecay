# Standalone impact, decisions, code queries and repository maps

`standalone.mjs` runs TraceDecay's impact read without T3. It composes the
shared core in `src/core/impact.ts` with a local SQLite decision history and the
native reader. The T3 host composes the same core with its own storage and
evidence services. Neither composition falls back to the other.

Run these commands from the TraceDecay checkout. Set `CHECKOUT` to the Git
worktree root you want to inspect. For saved decisions, set `HISTORY` to a
SQLite file outside that worktree.

## Dependencies

Use Node with TypeScript type stripping, `node:sqlite`, and `import.meta.main`
enabled. This checkout uses Effect 4.2.0 and Git on `PATH`. For code analysis,
build the native addon at `bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node`.

All commands use local schemas in `src/core`. They run without T3 packages,
a T3 server, or a TraceDecay daemon. This checkout links `effect` from the
paired T3 checkout. A standalone installation needs Effect available to
`standalone.mjs` and the core modules.

## Impact and decisions

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs target --history "$HISTORY" --remember "Keep the public function"
node plugin/t3/standalone.mjs "$CHECKOUT" src/lib.rs --history "$HISTORY"
```

The first command reads the file's symbols, callers and reaching tests with an
in-memory history. `--history` names a SQLite file that stores only decisions you
save with `--remember`. A decision is saved only when the source is indexed, and
the result is read again after the write. Every worktree of one repository shares
the main checkout's decision sequence. Each decision reports `matching`,
`changed`, `other-worktree` or `unavailable` against the current source.

A linked worktree with decisions from an older, checkout-local history fails
with reason `incompatible`. Set `LINKED_CHECKOUT` to its root and adopt that
history explicitly.

```sh
node plugin/t3/standalone.mjs "$LINKED_CHECKOUT" --history "$HISTORY" --adopt-history
```

Adoption validates every record and then moves the records into the main sequence
in one SQLite transaction. Each record keeps its original revision as
`checkoutRevision`. The command prints `{"moved":n,"projectRevision":r}`. Running
it again moves zero records. Adopting from the main checkout fails with reason
`invalid-input`.

### API

```js
import { adoptHistory, standalone } from './standalone.mjs';

const controller = new AbortController();
const read = await standalone({ root, path: 'src/lib.rs', symbol: 'target', history, signal: controller.signal });
const saved = await standalone({ root, path: 'src/lib.rs', history, note: 'Keep the public function' });
const adopted = await adoptHistory({ root: linkedRoot, history });
```

Each `standalone` call closes the native reader and SQLite connection on exit.
Adoption opens only the history. Cancellation before the insert prevents a
save. Cancellation during the subsequent read leaves the committed decision intact.

## Code queries and repository maps

```sh
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"symbols","filePath":"src/nested/defs.ts"}'
node plugin/t3/standalone.mjs "$CHECKOUT" --project-code \
  '{"operation":"callers","symbol":{"name":"greet","filePath":"src/nested/defs.ts"}}'
node plugin/t3/standalone.mjs "$CHECKOUT" --survey \
  '{"directory":"src","offset":0,"branches":false,"filesOnly":true}'
```

Each command accepts one JSON request of up to 65,536 bytes and prints one JSON
result. Use a checkout-relative path in a code query. In a map request, set
`directory` to `""` for the root. With `filesOnly: true`, a directory page includes
files in nested directories. Use `offset` to read the next page.

These commands read the selected checkout and keep the native query index in
memory. Each CLI command starts a fresh reader. A CLI `freshness` request reports
an unindexed checkout. To inspect changes against a prior query, reuse one
reader through the API.

### Read within an Effect scope

Pass your checkout root and cancellation signal to `readCheckout`.

```js
import * as Effect from 'effect/Effect';
import { openStandaloneQueries } from './standalone.mjs';

export function readCheckout(root, signal) {
  const program = Effect.scoped(Effect.gen(function* () {
    const reader = yield* openStandaloneQueries({ root });
    const callers = yield* reader.projectCode({
      operation: 'callers',
      symbol: { name: 'greet', filePath: 'src/nested/defs.ts' },
    });
    const map = yield* reader.survey({ directory: 'src', offset: 0, branches: false });
    return { callers, map };
  }));
  return Effect.runPromise(program, { signal });
}
```

Interrupting an active read closes the reader. Later queries in that scope fail
with reason `unavailable`. Open a new scope to query again.

## Errors

For storage and code query errors, match `_tag: 'FeatureProjectStorageError'`
and `reason` across both compositions. Standalone defines its own error class.

| Reason | Cause |
| --- | --- |
| `invalid-input` | A malformed request or path, a checkout missing from its repository's worktree list, or adoption from the main checkout |
| `unavailable` | A missing checkout, a closed reader, or evidence the reader cannot supply |
| `invalid-record` | A stored decision that fails validation or belongs to another path or revision |
| `incompatible` | Checkout-local history that has not been adopted |
| `conflict` | Another writer advanced the project revision during a save |

An impact path that fails the shared schema throws a `SchemaError`. Saving without
`--history`, or while the source is not indexed, fails with a plain `Error`.
