# Standalone code queries and repository maps

Run these commands from the TraceDecay checkout with the native addon in
`bazel-bin` and the linked T3 plugin dependencies available. Set `CHECKOUT` to the
Git worktree root you want to inspect.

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

## Read within an Effect scope

The example imports the API from a module in `plugin/t3`. Pass your checkout root
and cancellation signal to `readCheckout`.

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

Both methods use the T3 query schemas. Malformed requests fail with
`FeatureProjectStorageError` and reason `invalid-input`. A missing checkout or
evidence the reader cannot supply fails with reason `unavailable`. Interruption
during an active read closes the reader. Open a new scope to query again.
