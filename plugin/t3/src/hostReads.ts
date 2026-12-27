import type { PluginOperationJson } from '@t3tools/contracts';
import type { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import type * as Effect from 'effect/Effect';

export type SelectedQuery = (
  workerId: string, resourceId: string, input: typeof PluginOperationJson.Type, checkoutId: string,
) => Effect.Effect<typeof PluginOperationJson.Type, FeatureServiceError>;

export interface HostPullRequest {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly title: string;
  readonly isDraft: boolean;
  readonly author: string | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly url: string;
  readonly updatedAt: string;
}

/** Project reads that newer hosts add to an invocation. The pinned SDK can predate their types. */
export interface HostReads {
  readonly readProjectWorktrees?: Effect.Effect<{
    readonly worktrees: readonly { readonly id: string; readonly name: string; readonly branch: string | null }[];
    readonly truncated: boolean;
    readonly partial: boolean;
  }, FeatureServiceError>;
  readonly queryProjectWorktree?: SelectedQuery;
  readonly readOpenPullRequests?: Effect.Effect<{
    readonly pullRequests: readonly HostPullRequest[];
    readonly truncated: boolean;
    readonly failures: readonly string[];
    readonly observedAt: string | null;
  }, FeatureServiceError>;
}
