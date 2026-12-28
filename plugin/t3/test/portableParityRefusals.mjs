import assert from 'node:assert/strict';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';

const secret = 'parity_private_declaration';

// Both applications refuse the same reads without revealing private bytes. T3 owns
// worktree admission, while the CLI validates an explicit checkout argument.
// `hosted(input, options)` queries T3. `local(input, options)` runs the CLI.
export const refuseParity = Effect.fn('refuseParity')(function* ({ checkout, scratch, path, removed, hosted, local }) {
  const exclude = join(checkout, '.git/info/exclude');
  const ignored = join(checkout, 'private');
  const outside = join(scratch, 'outside.ts');
  const link = join(checkout, 'outside-link.ts');
  yield* Effect.promise(async () => {
    await mkdir(join(checkout, '.git/info'), { recursive: true });
    await writeFile(exclude, '/private/\n');
    await mkdir(ignored);
    for (const file of [join(ignored, 'secret.ts'), outside]) await writeFile(file, `export function ${secret}() {}\n`);
    await symlink(outside, link);
  });
  const symbols = filePath => ({ operation: 'symbols', filePath });
  const refusals = [
    ['a missing file', symbols('src/absent.ts'), 'unavailable'],
    ['an ignored file', symbols('private/secret.ts'), 'unavailable'],
    ['a link out of the checkout', symbols('outside-link.ts'), 'unavailable'],
    ['Git internals', symbols('.git/config'), 'invalid-input'],
    ['a path above the checkout', symbols('../outside.ts'), 'invalid-input'],
    ['a selector without a symbol', { operation: 'callers' }, 'invalid-input'],
    ['another checkout named in the query', { ...symbols(path), worktreePath: scratch }, 'invalid-input'],
    ['a removed worktree', symbols(path), 'invalid-input', removed],
  ];
  try {
    for (const [label, input, reason, owner] of refusals) {
      const error = yield* hosted(input, { owner }).pipe(Effect.flip);
      const answer = local(input, { owner, status: 1 });
      assert.equal(answer.state, reason, label);
      if (owner === removed) {
        assert.deepEqual([error.code, error.pluginError], ['unavailable', undefined], label);
      } else if (reason === 'unavailable') {
        // Ignored files and links outside the checkout must look just like absent files.
        assert.deepEqual(error.pluginError, { state: reason, cause: 'missing', retryable: false }, label);
        assert.deepEqual([answer.diagnostic.cause, answer.diagnostic.retryable], ['missing', false], label);
      } else {
        assert.equal(error.pluginError?.reason ?? error.code, reason, label);
      }
      assert.doesNotMatch(JSON.stringify([error, answer]), new RegExp(secret), label);
      assert.equal(answer.index, undefined, label);
      assert.equal(JSON.stringify(error).includes(scratch), false, label);
    }
    // A search cannot list what a direct read refuses.
    const search = { operation: 'search', text: secret, limit: 10 };
    for (const found of [yield* hosted(search), local(search)]) {
      assert.deepEqual([found.matches, found.nodes], [[], []]);
      assert.ok(found.sourceDigests.every(row => !/private|outside/.test(row.path)));
    }
    const denied = yield* hosted(symbols(path), { withoutFiles: true }).pipe(Effect.flip);
    assert.equal(denied.code, 'unavailable');
    assert.equal(JSON.stringify(denied).includes(scratch), false);
  } finally {
    yield* Effect.promise(() => Promise.all([ignored, outside, link, exclude]
      .map(file => rm(file, { recursive: true, force: true }))));
  }
});
