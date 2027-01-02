import { QueryFailure } from './core/queryFailure.ts';
import { GitRefName, IsoDateTime, OrchestrationV2TurnItemStatus, PositiveInt, PullRequestChecksState, PullRequestReviewDecision, PullRequestState } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import { FeatureProjectStorageCursor, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import * as SchemaGetter from 'effect/SchemaGetter';
import { ProviderChoice } from './generationModel.ts';
import { sha256Hex, sha256Hex as memberKey } from './core/hex.ts';
import { codePath } from './core/path.ts';
import { joinGaps } from './stackGaps.ts';
import { Places, RepositoryGraph, Survey, closedMember, graphInput, placesInputFor, submoduleSteps, surveyInput } from './core/survey.ts';

export { Places, RepositoryGraph, Survey };

const nullable = Schema.NullOr(Schema.String);
const checkout = Schema.Struct({
  id: Schema.String, name: Schema.String, branch: nullable,
  digest: Schema.optionalKey(sha256Hex),
});
const workIdentity = { id: Schema.String, scope: Schema.String, key: Schema.String, title: nullable };
const pullRequest = Schema.Struct({ kind: Schema.Literal('pr'), ...workIdentity,
    linkKey: Schema.optionalKey(Schema.Struct({ host: Schema.String, repository: Schema.String, number: Schema.Int })),
    stack: Schema.optionalKey(Schema.Struct({
      base: GitRefName, partial: Schema.Boolean,
      layers: Schema.Array(Schema.Struct({ id: Schema.String, position: PositiveInt })),
      gaps: Schema.optionalKey(Schema.Array(Schema.Struct({
        first: PositiveInt, last: PositiveInt,
        reason: Schema.Literals(['dismissed', 'unlinked', 'unverified', 'omitted', 'trimmed', 'mixed']),
      }))),
    })),
    snapshot: Schema.NullOr(Schema.Struct({
      state: PullRequestState, draft: Schema.Boolean, checks: Schema.NullOr(PullRequestChecksState),
      review: Schema.NullOr(PullRequestReviewDecision), syncedAt: Schema.String,
      headBranch: Schema.optionalKey(GitRefName), baseBranch: Schema.optionalKey(GitRefName),
      updatedAt: Schema.optionalKey(Schema.String), rebaseRequired: Schema.optionalKey(Schema.Boolean),
      linesChanged: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      author: Schema.optionalKey(Schema.String),
    })) });
const linkedWork = Schema.Union([pullRequest, Schema.Struct({ kind: Schema.Literal('issue'), ...workIdentity })]);
// The server can trim the work list to fit the thread after projection.
const visibleWork = Schema.Array(linkedWork).pipe(Schema.decode({
  decode: SchemaGetter.passthrough(),
  encode: SchemaGetter.transform(work => {
    const ids = new Set(work.filter(item => item.kind === 'pr').map(item => item.id));
    return work.map(item => {
      if (item.kind !== 'pr' || !item.stack) return item;
      const layers = item.stack.layers.filter(layer => ids.has(layer.id));
      if (layers.length === item.stack.layers.length) return item;
      const gaps = joinGaps([...(item.stack.gaps ?? []), ...item.stack.layers.filter(layer => !ids.has(layer.id))
        .map(({ position }) => ({ first: position, last: position, reason: 'trimmed' as const }))]);
      const snapshot = item.snapshot && { ...item.snapshot };
      if (snapshot && snapshot.baseBranch !== item.stack.base) delete snapshot.baseBranch;
      return { ...item, snapshot, stack: { ...item.stack, layers, gaps, partial: true } };
    });
  }),
}));
const fileObservation = Schema.Struct({
  id: Schema.String, kind: Schema.Literals(['file_change', 'checkpoint']), path: Schema.String,
  status: Schema.String, at: Schema.String, checkoutId: nullable,
  previousPath: Schema.optionalKey(Schema.String), refused: Schema.optionalKey(Schema.Literal(true)),
  revision: Schema.optionalKey(Schema.String), action: Schema.optionalKey(Schema.String),
  additions: Schema.optionalKey(Schema.Int), deletions: Schema.optionalKey(Schema.Int),
  provider: Schema.optionalKey(nullable),
});
const actor = Schema.Struct({
  childThreadId: Schema.optionalKey(Schema.String),
  settled: Schema.optionalKey(Schema.Boolean), quiet: Schema.optionalKey(Schema.Boolean),
  historyIncomplete: Schema.optionalKey(Schema.Literal(true)), editsIncomplete: Schema.optionalKey(Schema.Literal(true)),
  lastRun: Schema.optionalKey(Schema.Struct({
    status: Schema.Literals(['completed', 'failed', 'cancelled', 'interrupted']), at: Schema.String,
  })),
  files: Schema.optionalKey(Schema.Array(fileObservation)), refusals: Schema.optionalKey(Schema.Array(fileObservation)),
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({
    id: Schema.String, at: Schema.String,
    kind: Schema.Literals(['command', 'test', 'file_search', 'web_search', 'message']),
    status: Schema.Literals(['completed', 'failed', 'cancelled', 'interrupted']),
    checkoutId: nullable, exitCode: Schema.optionalKey(Schema.Int), provider: Schema.optionalKey(nullable),
    fileAccess: Schema.optionalKey(Schema.Struct({
      kind: Schema.Literals(['read', 'search']), paths: Schema.Array(Schema.String),
    })),
  }))),
  checkout: Schema.optionalKey(checkout), work: Schema.optionalKey(visibleWork),
  id: Schema.String, name: Schema.String, provider: Schema.String, parentId: nullable,
  link: Schema.Literals(['root', 'linked', 'missing_parent', 'cycle']),
  status: nullable, startedAt: nullable, endedAt: nullable,
});
const operation = Schema.Struct({
  childThreadId: Schema.optionalKey(Schema.String),
  id: Schema.String, actorId: nullable, kind: Schema.String, label: Schema.String, status: Schema.String,
  target: Schema.optionalKey(Schema.Struct({
    path: Schema.String, checkoutId: nullable, at: Schema.String, more: Schema.optionalKey(PositiveInt),
  })),
});
const request = Schema.Struct({
  owner: Schema.Struct({
    environmentId: Schema.String, projectId: Schema.String, threadId: Schema.String, requestId: Schema.String,
  }),
  implicated: Schema.NullOr(Schema.Struct({
    actorId: Schema.String, precision: Schema.Literals(['exact', 'ancestor']),
    // Saved when the actor belongs to another thread's row. If that thread leaves the project, the ancestor stands in.
    childThreadId: Schema.optionalKey(Schema.String), ancestorId: Schema.optionalKey(Schema.String),
  })),
  kind: Schema.String, reason: nullable, at: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.Union([
    Schema.Struct({ kind: Schema.Literal('file'), path: Schema.String, more: Schema.optionalKey(PositiveInt),
      outside: Schema.optionalKey(Schema.Literal(true)) }),
    Schema.Struct({ kind: Schema.Literal('command'), text: Schema.String }),
  ])),
  response: Schema.Union([
    Schema.Struct({ type: Schema.Literals(['live', 'message']) }),
    Schema.Struct({ type: Schema.Literal('not_resumable'), reason: Schema.String }),
  ]),
});

export const ThreadSummary = Schema.Struct({
  type: Schema.Literal('thread'),
  threadId: Schema.String,
  revision: Schema.String,
  watermark: Schema.optionalKey(Schema.Int),
  actors: Schema.Array(actor),
  operations: Schema.Array(operation),
  compaction: Schema.optionalKey(Schema.Struct({
    status: OrchestrationV2TurnItemStatus, updatedAt: IsoDateTime,
    /** Absent when the event history cannot establish the provider. */
    provider: Schema.optionalKey(Schema.String),
  })),
  requests: Schema.Array(request),
  deliveries: Schema.optionalKey(Schema.Array(Schema.Struct({
    messageId: Schema.String, senderThreadId: Schema.String, recipientThreadId: Schema.String, at: Schema.String,
  }))),
  /** Linked pull requests and issues that did not fit. */
  omittedWork: Schema.optionalKey(PositiveInt),
  gaps: Schema.Array(Schema.String),
});
export type ThreadSummary = typeof ThreadSummary.Type;

const sequence = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const ReplayGap = Schema.Struct({ afterSequence: sequence, throughSequence: sequence });
export type ReplayGap = typeof ReplayGap.Type;

/** Raise this when saved rows need a rebuild. The worker's version would also delete its cache. */
export const rowFormat = 5;
export const Checkpoint = Schema.Struct({
  type: Schema.Literal('checkpoint'),
  cache: Schema.String,
  // Absent while any saved row can still call every earlier edit the current provider's.
  rowFormat: Schema.optionalKey(sequence),
  cursor: Schema.NullOr(Schema.String),
  watermark: Schema.optionalKey(sequence),
  lastReplayGap: Schema.optionalKey(ReplayGap),
  // When the last pass that read every thread began. Absent when the next rebuild must read them all.
  rebuiltAt: Schema.optionalKey(sequence),
  // When the unfinished pass of `scan` began, if it reads every thread.
  rebuildingSince: Schema.optionalKey(sequence),
  // Threads whose latest changes were not read. The cursor may be past them.
  unread: Schema.optionalKey(Schema.Array(Schema.String)),
  // Saved while `cursor` is null. Threads up to `after`, in T3's order, owe only the changes since this cursor.
  // With a null `after`, that is true of every thread.
  scan: Schema.optionalKey(Schema.Struct({
    cursor: Schema.String, watermark: sequence, rowFormat: sequence, after: Schema.NullOr(Schema.String),
  })),
});

export const identity = {
  pluginId: 'tracedecay/workspace',
  // Release Please writes the product version here. Nobody edits it by hand.
  releaseId: 'tracedecay-v1.0.0-beta.167', // x-release-please-version
  hostApiVersion: '1',
} as const;

export const generationModels = defineFeatureOperation({
  localId: 'generation-models', version: '1', scope: 'thread', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Array(ProviderChoice),
  error: Schema.Never,
});

export const openIssues = defineFeatureOperation({
  localId: 'open-issues', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({}),
  output: Schema.Struct({
    observedAt: Schema.String, partial: Schema.Boolean,
    issues: Schema.Array(Schema.Struct({ kind: Schema.Literal('issue'), ...workIdentity, stateName: Schema.String })),
  }),
  error: FeatureProjectStorageError,
});

/** `incomplete` means some open pull requests are missing here, so absence never means closed. */
export const openPullRequests = defineFeatureOperation({
  localId: 'open-pull-requests', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({}),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literal('unsupported') }),
    Schema.Struct({ state: Schema.Literal('listed'), incomplete: Schema.Boolean, pullRequests: Schema.Array(pullRequest) }),
  ]),
  error: FeatureProjectStorageError,
});

export const readSquad = defineFeatureOperation({
  localId: 'roster', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({
    cursor: Schema.optionalKey(FeatureProjectStorageCursor),
    knownRevision: Schema.optionalKey(Schema.Int),
    countActors: Schema.optionalKey(Schema.Boolean),
    /** The `held` of the last answer that this reader kept, or empty for none. It then gets only the differences. */
    held: Schema.optionalKey(Schema.String),
    /** With `held`: one answer can cover this many pages. */
    pages: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))),
  }),
  output: Schema.Struct({
    revision: Schema.Int,
    state: Schema.Literals(['ready', 'updating', 'unchanged', 'retrying']),
    threads: Schema.Array(ThreadSummary),
    lastReplayGap: Schema.optionalKey(ReplayGap),
    actorCount: Schema.optionalKey(Schema.Int),
    /** Names what the reader holds once it has kept `threads` and dropped `removed`. */
    held: Schema.optionalKey(Schema.Struct({
      name: Schema.String, removed: Schema.Array(Schema.String),
      /** How many threads that is, and how many pages this answer covers. */
      count: Schema.Int, pages: Schema.Int,
      /** The server does not know what the reader holds. These are the first pages, for a reader that drops everything. */
      restarted: Schema.Boolean,
    })),
    next: Schema.NullOr(FeatureProjectStorageCursor),
  }),
  error: FeatureProjectStorageError,
});

/** T3 left its file reads out of this invocation, as it does for a connection without file access. */
export const FileAccessRefusal = Schema.Struct({ state: Schema.Literal('forbidden') });
const survey = {
  version: '1', access: 'read', input: surveyInput, output: Survey,
  error: Schema.Union([FeatureProjectStorageError, QueryFailure, FileAccessRefusal]),
} as const;
const projectRepositoryId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}\.[a-f0-9]{64}$/));
/** A checkout inside the project: a repository T3 lists, then submodules that it or the project's own checkout records. */
export const memberSelection = {
  repository: Schema.optionalKey(projectRepositoryId), submodule: Schema.optionalKey(submoduleSteps),
};
export const projectWorktreeId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}\.[a-f0-9]{64}\.[a-f0-9]{64}$/));
/** A project read names a member, a linked worktree, or neither for the project's own folder. */
const projectSelector = { ...memberSelection, worktree: Schema.optionalKey(projectWorktreeId) };
const projectSelection = Schema.fieldsAssign(projectSelector);
export const repositoryListing = Schema.Struct({
  repositories: Schema.Array(Schema.Struct({ id: projectRepositoryId, name: Schema.String.check(Schema.isMaxLength(96)) }))
    .check(Schema.isMaxLength(129)),
  partial: Schema.Boolean,
});
export const projectRepositories = defineFeatureOperation({
  localId: 'project-repositories', version: '1', scope: 'project', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: repositoryListing,
  error: FeatureProjectStorageError,
});

/**
 * Every checkout inside a project. `key` names the place it stands at, and its
 * land is saved under it. `generation` changes with the checkout. A repository
 * T3 tracks outside the project's folder has no path there.
 */
export const ProjectMember = Schema.Struct({
  key: memberKey, name: Schema.String.check(Schema.isMaxLength(96)),
  /** The entrance: a path in the checkout or folder that contains this one. `within` names it, unless it is the project itself. */
  path: Schema.optionalKey(codePath), within: Schema.optionalKey(memberKey),
  ...memberSelection,
  generation: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(129))),
  checkoutId: Schema.optionalKey(memberKey), closed: Schema.optionalKey(closedMember),
});
export const projectMembers = defineFeatureOperation({
  localId: 'project-members', version: '1', scope: 'project', access: 'read',
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Struct({
    /** The address of the project's own folder, when it can be read. */
    checkoutId: Schema.optionalKey(memberKey),
    members: Schema.Array(ProjectMember).check(Schema.isMaxLength(128)),
    /** Some checkouts were not reached in time or did not fit. Asking again continues. */
    partial: Schema.Boolean,
  }),
  error: FeatureProjectStorageError,
});
/**
 * `incomplete` means a worktree can be missing here without being gone. With the `repository` of a survey,
 * only its worktrees are listed, and up to twelve carry the address that their own survey reports.
 */
export const projectWorktrees = defineFeatureOperation({
  localId: 'project-worktrees', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({ repository: Schema.optionalKey(sha256Hex) }),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literal('unsupported') }),
    Schema.Struct({ state: Schema.Literal('listed'), incomplete: Schema.Boolean,
      worktrees: Schema.Array(Schema.Struct({ id: projectWorktreeId, name: Schema.String, branch: nullable,
        checkoutId: Schema.optionalKey(sha256Hex) })) }),
  ]),
  error: FeatureProjectStorageError,
});

export const checkoutRepositoryId = Schema.String.check(Schema.isBetweenLength(1, 512));
const selectable = Schema.fieldsAssign({ repository: Schema.optionalKey(checkoutRepositoryId) });
// Only add a selector. The locate check still applies to the original survey fields.
const selectedSurvey = <Selector extends Schema.Struct.Fields>(selector: Selector) => surveyInput.mapFields(
  fields => ({ ...fields, ...selector }), { unsafePreserveChecks: true },
);
export const projectSurvey = defineFeatureOperation({ ...survey, input: selectedSurvey(projectSelector), localId: 'project-map', scope: 'project' });
export const threadSurvey = defineFeatureOperation({
  ...survey, input: selectedSurvey({ repository: Schema.optionalKey(checkoutRepositoryId) }), localId: 'checkout-map', scope: 'thread',
});

const landCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const landUnit = Schema.Int.check(Schema.isGreaterThan(0));
/** A project's place on the shared map. Numbers only, so land out of reach is an unnamed gap. */
export const LandRecord = Schema.Struct({
  gate: landCount, settled: landCount,
  land: Schema.Array(Schema.Struct({ band: landUnit, bands: landUnit, width: landUnit, layout: Schema.optionalKey(landUnit) }))
    .check(Schema.isMaxLength(256)),
});
export const projectLand = defineFeatureOperation({
  localId: 'project-land', version: '1', scope: 'project', access: 'read',
  input: Schema.Struct({ more: Schema.optionalKey(Schema.Boolean), ...memberSelection }),
  output: LandRecord,
  error: FeatureProjectStorageError,
});

const graph = {
  version: '1', access: 'read', input: graphInput, output: RepositoryGraph, error: FeatureProjectStorageError,
} as const;
export const projectGraph = defineFeatureOperation({ ...graph, input: projectSelection(graphInput), localId: 'project-graph', scope: 'project' });
export const threadGraph = defineFeatureOperation({
  ...graph, input: selectable(graphInput), localId: 'checkout-graph', scope: 'thread',
});

const places = {
  version: '2', access: 'read', output: Places, error: FeatureProjectStorageError,
} as const;
export const projectPlaces = defineFeatureOperation({
  ...places, input: placesInputFor(projectSelector),
  localId: 'project-places', scope: 'project',
});
export const threadPlaces = defineFeatureOperation({
  ...places, input: placesInputFor({ repository: Schema.optionalKey(checkoutRepositoryId) }),
  localId: 'checkout-places', scope: 'thread',
});
