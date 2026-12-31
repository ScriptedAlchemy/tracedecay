import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import type { WorkerSourceQuery } from './hostedSource.ts';
import { makeSourceLookup } from './codeSource.ts';
import { queryFailure } from './queryFailure.ts';
import { makeReadPolicy } from './readPolicy.ts';
import { readSourceRange } from './sourceRange.ts';
import { readSource, sourceHost } from './sourceReader.ts';
import { readHead } from './workerSources.ts';

const denied = queryFailure('unreadable');

// Classify with the standalone policy, but only T3 may supply hosted bytes.
// Refuse even an in-tree link, including one in an ancestor directory.
export const workerSource = Effect.fn('TraceDecay.workerSource')(function* (
  root: string, checkoutPath: string, input: typeof WorkerSourceQuery.Type,
  projectCode: Parameters<typeof makeSourceLookup>[0]['projectCode'],
  confirmSample: (head: string | undefined, files: { path: string; stamp: string; sha: string }[]) => Effect.Effect<boolean, unknown>,
) {
  if (!(yield* sourceHost(root))) return denied;
  const head = yield* readHead(root);
  const policy = yield* makeReadPolicy(root);
  let observed: { path: string; stamp: string; sha: string; source: Uint8Array } | null | undefined;
  const readFile = Effect.fnUntraced(function* (path: string) {
    const file = join(root, path);
    const physical = yield* Effect.tryPromise(() => realpath(file));
    if (physical !== file) return yield* Effect.fail(denied);
    const entry = yield* policy.inspect(path);
    if (entry.link || (entry.class !== 'tracked' && entry.class !== 'untracked')) return yield* Effect.fail(denied);
    observed = yield* readSource(root, path, { raw: true });
    if (!observed) return yield* Effect.fail(denied);
    return observed.source;
  });
  const result = 'symbol' in input
    ? yield* makeSourceLookup({ checkoutPath, projectCode, readFile }).lookup(input)
    : { state: 'range', checkoutPath, ...yield* readSourceRange(input, readFile) };
  if (observed && !(yield* confirmSample(head, [observed]))) return queryFailure('stale');
  return result;
}, Effect.catch(error => Effect.succeed(
  error && typeof error === 'object' && 'reason' in error &&
    (error.reason === 'invalid-input' || error.reason === 'out-of-range') ? queryFailure('invalid-input') : denied,
)));
