import { relative, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import type { SourceRangeFile } from './sourceRange.ts';
import type { EditorQueryScope } from './lspFeatures.ts';
import { makeReadPolicy } from './readPolicy.ts';
import { verifyQueryCheckout } from './standaloneIdentity.ts';

// Use one admitted revision for indexing, source reads and digest verification.
// A refused buffer shadows the disk copy as well.
export const openEditorSources = Effect.fn('TraceDecay.openEditorSources')(function* (
  root: string, checkoutPath: string, editor: EditorQueryScope,
) {
  const policy = yield* makeReadPolicy(checkoutPath);
  const entries = yield* Effect.forEach(editor.documents, ([path, document]) =>
    Effect.result(policy.admitEditor(path)).pipe(Effect.map(result => [path, Result.map(result, () => ({
      document, bytes: Buffer.from(document.text),
    }))] as const)), { concurrency: 4 });
  const sources = new Map(entries);
  const documents = new Map(entries.map(([path, result]) => [path, Result.isSuccess(result) ? result.success.document : null]));
  const read = (path: string, disk: () => ReturnType<SourceRangeFile>) => {
    const source = sources.get(path);
    return source ? Effect.fromResult(Result.map(source, value => value.bytes)) : disk();
  };
  const refusal = (path: string | undefined) => {
    const source = path === undefined ? undefined : sources.get(path);
    return source && Result.isFailure(source) ? source.failure : undefined;
  };
  const evidence = (disk: SourceRangeFile): SourceRangeFile => absolute =>
    read(relative(checkoutPath, absolute).split(sep).join('/'), () => disk(absolute));
  return {
    documents, read, refusal, evidence,
    range: (path: string) => read(path, () => policy.readAllowed(path)),
    verify: Effect.andThen(verifyQueryCheckout(root, editor.checkoutId),
      Effect.forEach(entries, ([path, source]) => Result.isSuccess(source) ? policy.admitEditor(path) : Effect.void,
        { concurrency: 4, discard: true })),
  };
});
