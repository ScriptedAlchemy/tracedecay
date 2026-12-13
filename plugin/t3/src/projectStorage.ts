import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';

// Collection revisions are shared by every thread in a project. Retry only a
// fresh read/compare/write, never the provider request or other external work.
export const retryStorageConflict = Effect.retry({
  times: 3,
  while: (error: unknown) => error instanceof FeatureProjectStorageError && error.reason === 'conflict',
});
