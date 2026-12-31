import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import { recentScoutEdit } from './scout.ts';

export type ContextCheckout = {
  readonly worktree: string;
  readonly evidenceRevision: string;
};

export type ContextIntent =
  | { readonly kind: 'recall'; readonly path: string }
  | { readonly kind: 'scout'; readonly requestedAt: DateTime.Utc };

export type ScoutEdit = {
  readonly id: string;
  readonly path: string;
  readonly completedAt: DateTime.Utc;
  readonly checkout: ContextCheckout;
};

type DecisionCitation = { readonly path: string; readonly worktree: string; readonly revision: number };
type ReadFailure = { readonly state: 'unavailable' | 'stale' };
type Selection<Decision> =
  | ReadFailure
  | { readonly state: 'none' }
  | {
    readonly state: 'selected';
    readonly checkout: ContextCheckout;
    readonly projectRevision: number;
    readonly decisions: readonly Decision[];
    readonly edit?: ScoutEdit;
  };

export const selectDecisionContext = Effect.fn('TraceDecay.selectDecisionContext')(
  function* <Decision extends DecisionCitation>(
    { intent, checkout }: { readonly intent: ContextIntent; readonly checkout: ContextCheckout },
    sources: {
      readonly readScoutEdit: Effect.Effect<ScoutEdit | undefined, ReadFailure>;
      readonly readDecisions: (path: string) => Effect.Effect<
        { readonly revision: number; readonly items: readonly Decision[] },
        ReadFailure
      >;
    },
  ): Effect.fn.Return<Selection<Decision>, ReadFailure> {
    let edit: ScoutEdit | undefined;
    let path: string;
    if (intent.kind === 'scout') {
      edit = yield* sources.readScoutEdit;
      if (!edit) return { state: 'none' };
      if (edit.checkout.worktree !== checkout.worktree || edit.checkout.evidenceRevision !== checkout.evidenceRevision)
        return { state: 'stale' };
      const now = yield* DateTime.now;
      if (!recentScoutEdit(DateTime.toEpochMillis(edit.completedAt), DateTime.toEpochMillis(intent.requestedAt),
        DateTime.toEpochMillis(now))) return { state: 'none' };
      path = edit.path;
    } else {
      path = intent.path;
    }

    const page = yield* sources.readDecisions(path);
    if (!Number.isSafeInteger(page.revision) || page.revision < 0 || page.items.some(item =>
      item.path !== path || !Number.isSafeInteger(item.revision) || item.revision < 1 || item.revision > page.revision,
    )) return { state: 'unavailable' };

    const matching = page.items.filter(item => item.worktree === checkout.worktree)
      .sort((left, right) => right.revision - left.revision);
    if (!matching.length) return { state: 'none' };
    return {
      state: 'selected', checkout, projectRevision: page.revision,
      decisions: edit ? matching.slice(0, 1) : matching, ...(edit && { edit }),
    };
  },
  Effect.catch(failure => Effect.succeed(failure)),
);
