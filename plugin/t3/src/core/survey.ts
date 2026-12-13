import * as Schema from 'effect/Schema';
import { relativePath } from './path.ts';

const nullable = Schema.NullOr(Schema.String);
const nonnegative = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const surveyInput = Schema.Struct({
  directory: Schema.Union([Schema.Literal(''), relativePath]), offset: nonnegative, branches: Schema.Boolean,
  search: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(360))),
  filesOnly: Schema.optionalKey(Schema.Boolean),
});
const repositoryEntry = Schema.Struct({
  path: relativePath, folder: Schema.Boolean, files: nonnegative, changed: nonnegative, extension: Schema.String,
});
export const Survey = Schema.Struct({
  checkoutId: Schema.String, branch: nullable, head: nullable, baseline: nullable, shallow: Schema.Boolean,
  count: nonnegative, total: nonnegative, partial: Schema.Boolean, observedAt: nonnegative,
  tips: Schema.Array(Schema.Struct({
    name: nullable, checkoutId: nullable, worktree: nullable, current: Schema.Boolean, prunable: Schema.Boolean,
    at: Schema.NullOr(Schema.Int), primary: Schema.Boolean,
    ahead: Schema.NullOr(nonnegative), behind: Schema.NullOr(nonnegative),
  })),
  entries: Schema.Array(repositoryEntry),
  largest: Schema.Array(repositoryEntry),
  changes: Schema.Array(Schema.Struct({
    from: relativePath, to: Schema.NullOr(relativePath), before: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  })),
});
