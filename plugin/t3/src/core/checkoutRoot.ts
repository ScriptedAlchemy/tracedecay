import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { toUSVString } from 'node:util';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { git, gitLines } from './git.ts';

// A standalone command names its checkout explicitly. The checkout is the
// working-tree top level itself: a path inside a checkout is refused with the
// enclosing root, never widened to it. Revisions resolve only in that checkout.

const maxRefBytes = 256;
const maxPathBytes = 4096;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export const CheckoutProblem = Schema.Literals([
  'missing', 'not-directory', 'not-git', 'bare', 'inside-checkout', 'git-unavailable',
]);

export class CheckoutRootError extends Schema.TaggedError<CheckoutRootError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['invalid-input', 'unavailable']),
  diagnostic: Schema.Struct({
    searched: Schema.String,
    problem: CheckoutProblem,
    root: Schema.optionalKey(Schema.String),
    recovery: Schema.String,
  }),
}) {}

export class RevisionError extends Schema.TaggedError<RevisionError>()('FeatureProjectStorageError', {
  reason: Schema.Literals(['invalid-input', 'unresolved-revision']),
  diagnostic: Schema.Struct({ checkoutPath: Schema.String, ref: Schema.String, recovery: Schema.String }),
}) {}

export type Checkout = {
  readonly root: string;
  readonly commonDirectory: string;
  readonly head: string | null;
};

type Problem = typeof CheckoutProblem.Type;

declare const __TRACEDECAY_STANDALONE_VERSION__: string;
/** The file to run. The packed application has it under its .mjs name. */
const command = typeof __TRACEDECAY_STANDALONE_VERSION__ === 'undefined' ? 'standalone.ts' : 'standalone.mjs';

const quote = (path: string) => JSON.stringify(path);

const refuse = (searched: string, problem: Problem, recovery: string, root?: string) => new CheckoutRootError({
  reason: problem === 'git-unavailable' ? 'unavailable' : 'invalid-input',
  diagnostic: { searched, problem, recovery, ...(root !== undefined && { root }) },
});

const gitUnavailable = (searched: string) => refuse(searched, 'git-unavailable',
  `Run \`git -C ${quote(searched)} rev-parse --show-toplevel\` to see why Git could not read the checkout, then rerun ${command} ${quote(searched)}.`);

const revParse = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, ['rev-parse', ...args], { maxBuffer: 1 << 20, requireUtf8: true }).pipe(Effect.match({
    onSuccess: stdout => ({ code: 0, stdout, stderr: '' }),
    onFailure: error => ({ code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }),
  }));

/**
 * The physical path, only when a string can name it exactly. Node replaces bytes
 * that are not UTF-8 with U+FFFD, and that spelling can name another directory.
 */
export const physicalPath = async (path: string) => exactPath(await realpath(wellFormed(path), { encoding: 'buffer' }));
export const physicalPathSync = (path: string) => exactPath(realpathSync.native(wellFormed(path), { encoding: 'buffer' }));

const notUtf8 = () => Object.assign(new Error('The path is not valid UTF-8'), { code: 'EILSEQ' });
function wellFormed(path: string) {
  if (toUSVString(path) !== path) throw notUtf8();
  return path;
}
function exactPath(bytes: Buffer) {
  if (!isUtf8(bytes)) throw notUtf8();
  return bytes.toString('utf8');
}

const canonical = (path: string) => Effect.tryPromise({ try: () => physicalPath(path), catch: error => error });

export const isCheckoutArgument = (argument: unknown): argument is string => typeof argument === 'string' &&
  argument !== '' && !argument.includes('\0') && Buffer.byteLength(argument) <= maxPathBytes && toUSVString(argument) === argument;

export const resolveCheckout = Effect.fn('TraceDecay.resolveCheckout')(function* (argument: string) {
  const valid = isCheckoutArgument(argument);
  const named = valid ? resolve(argument) : String(argument);
  const missing = (reason: 'invalid-input' | 'unavailable') => new CheckoutRootError({
    reason,
    diagnostic: {
      searched: named, problem: 'missing',
      recovery: `Run ${command} with the path of an existing checkout directory in place of ${quote(named)}.`,
    },
  });
  if (!valid) return yield* missing('invalid-input');
  const searched = yield* canonical(named).pipe(Effect.mapError(error => {
    const code = (error as { code?: unknown } | null)?.code;
    return missing(code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EILSEQ' ? 'invalid-input' : 'unavailable');
  }));
  const entry = yield* Effect.tryPromise({ try: () => lstat(searched), catch: () => missing('unavailable') });
  if (!entry.isDirectory()) return yield* refuse(searched, 'not-directory',
    `Run ${command} with the checkout directory that contains ${quote(searched)}, not the file itself.`);

  const kind = yield* revParse(searched, [
    '--is-bare-repository', '--is-inside-git-dir', '--path-format=absolute', '--git-common-dir',
  ]);
  if (kind.code === 128 && /not a git repository/i.test(kind.stderr)) return yield* refuse(searched, 'not-git',
    `Run \`git init\` in ${quote(searched)} or run ${command} with the root of an existing Git checkout.`);
  const [bare, insideGitDirectory, common] = gitLines(kind.stdout);
  if (kind.code !== 0 || !common) return yield* gitUnavailable(searched);
  if (bare === 'true') return yield* refuse(searched, 'bare',
    `Run \`git -C ${quote(searched)} worktree add <path>\` and then run ${command} <path>; a bare repository has no working tree.`);
  if (insideGitDirectory === 'true') return yield* refuse(searched, 'inside-checkout',
    `Run ${command} with the working tree that owns the Git directory ${quote(searched)}, not the Git directory itself.`);

  const top = yield* revParse(searched, ['--path-format=absolute', '--show-toplevel']);
  const toplevel = gitLines(top.stdout)[0];
  if (top.code !== 0 || !toplevel) return yield* gitUnavailable(searched);
  const root = yield* canonical(toplevel).pipe(Effect.mapError(() => gitUnavailable(searched)));
  if (root !== searched) return yield* refuse(searched, 'inside-checkout',
    `Run ${command} ${quote(root)} with the same arguments; ${quote(searched)} is inside that checkout.`, root);
  const commonDirectory = yield* canonical(common).pipe(Effect.mapError(() => gitUnavailable(searched)));

  const current = yield* revParse(root, ['--verify', '--quiet', '--end-of-options', 'HEAD^{commit}']);
  const head = gitLines(current.stdout)[0] ?? '';
  // Exit 1 without output is an unborn branch.
  if (current.code === 1 && head === '') return { root, commonDirectory, head: null } satisfies Checkout;
  if (current.code !== 0 || !objectId.test(head)) return yield* gitUnavailable(root);
  return { root, commonDirectory, head } satisfies Checkout;
});

const validRef = (ref: unknown): ref is string => typeof ref === 'string' && ref !== '' && !ref.startsWith('-') &&
  !/[\s\0]/.test(ref) && Buffer.byteLength(ref) <= maxRefBytes;

export const resolveRevision = Effect.fn('TraceDecay.resolveRevision')(function* (checkout: Checkout, ref: string) {
  const checkoutPath = checkout.root;
  if (!validRef(ref)) return yield* new RevisionError({
    reason: 'invalid-input',
    diagnostic: {
      checkoutPath, ref: String(ref),
      recovery: `Run ${command} ${quote(checkoutPath)} with a branch, tag or commit id of at most ${maxRefBytes} bytes that has no whitespace and does not start with "-".`,
    },
  });
  const found = yield* revParse(checkoutPath, ['--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  const oid = gitLines(found.stdout)[0] ?? '';
  if (found.code === 1 && oid === '') return yield* new RevisionError({
    reason: 'unresolved-revision',
    diagnostic: {
      checkoutPath, ref,
      recovery: `Revision ${quote(ref)} is not a commit in the checkout ${quote(checkoutPath)}; run ${command} again with the checkout that contains that commit.`,
    },
  });
  if (found.code !== 0 || !objectId.test(oid)) return yield* gitUnavailable(checkoutPath);
  return { oid };
});
