import { createHash } from 'node:crypto';
import { readFile as readNodeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { codePath } from './path.ts';
import type { ProjectCodeQueryResult } from './projectCode.ts';

type Answer = typeof ProjectCodeQueryResult.Type;

export const maxCitedFiles = 50;
const readConcurrency = 8;

export type ChangedSource = { path: string; indexedDigest: string; currentDigest: string | null };
export type EvidenceCheck =
  | { state: 'current'; result: Answer }
  | { state: 'stale'; operation: Answer['operation']; changed: ChangedSource[]; unverified: string[] };

// readFile receives an absolute path inside checkoutPath. A failure whose code
// is ENOENT or ENOTDIR means the cited file no longer exists. Any other failure
// leaves the file unverified.
export type EvidenceSources = {
  checkoutPath: string;
  readFile: (absolutePath: string) => Effect.Effect<Uint8Array, unknown>;
};

export const readFileBytes = (absolutePath: string): Effect.Effect<Uint8Array, unknown> =>
  Effect.tryPromise({ try: signal => readNodeFile(absolutePath, { signal }), catch: error => error });

const isPath = Schema.is(codePath);
const missing = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// Every path that an answer shows to the caller. A path without a source
// digest cannot be checked, so the answer cannot be returned as current.
function shownPaths(result: Answer) {
  return [
    ...result.nodes.map(node => node.path),
    ...result.matches.map(match => match.symbol.path),
    ...result.selection.candidates.map(symbol => symbol.path),
    ...result.files.map(file => file.path),
    ...result.unresolvedReferences.map(reference => reference.filePath),
  ];
}

// Confirms that each file a project-code answer cites still has the bytes the
// index read. A stale verdict withholds the whole answer: it names the changed,
// deleted and unverifiable files and never returns nodes or edges.
export const checkEvidence = ({ checkoutPath, readFile }: EvidenceSources) =>
  Effect.fn('TraceDecay.checkEvidence')(function* (result: Answer) {
    const sameCheckout = result.checkoutPath === checkoutPath;
    const checkable = result.sourceDigests.filter((row, index) =>
      sameCheckout && row.verified && index < maxCitedFiles && isPath(row.path));
    const paths = [...new Set(checkable.map(row => row.path))];
    const reads = yield* Effect.forEach(paths, path =>
      Effect.result(readFile(join(checkoutPath, path))).pipe(Effect.map(read =>
        Result.isSuccess(read) ? sha256(read.success) : missing(read.failure) ? null : undefined)),
    { concurrency: readConcurrency });
    const current = new Map(paths.map((path, index) => [path, reads[index]]));

    const changed: ChangedSource[] = [];
    const seen = new Set<string>();
    for (const { path, digest: indexedDigest } of checkable) {
      const currentDigest = current.get(path);
      if (currentDigest === undefined || currentDigest === indexedDigest || seen.has(path + indexedDigest)) continue;
      seen.add(path + indexedDigest);
      changed.push({ path, indexedDigest, currentDigest });
    }
    const cited = new Set(result.sourceDigests.map(row => row.path));
    const unverified = new Set([
      ...result.sourceDigests.filter(row => !checkable.includes(row) || current.get(row.path) === undefined)
        .map(row => row.path),
      ...shownPaths(result).filter(path => !cited.has(path)),
    ]);
    if (changed.length === 0 && unverified.size === 0) return { state: 'current', result } satisfies EvidenceCheck;
    return { state: 'stale', operation: result.operation, changed, unverified: [...unverified] } satisfies EvidenceCheck;
  });
