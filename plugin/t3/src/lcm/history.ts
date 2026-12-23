import { PLUGIN_OPERATION_MAX_BYTES } from '@t3tools/contracts';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import * as Effect from 'effect/Effect';
import {
  hostedSummaryReadCurrent, loadHostedPublication, openHostedSummaryRead, readHostedStep, readRetainedStep, summaryExcerpt, validateHostedPublication,
} from './hosted.ts';
import {
  hostedSummaryHistoryDefinition, maxHistoryExcerpt, maxHistoryMatches, maxHistoryPrevious, maxSourceExcerpt,
} from './hostedDefinition.ts';
import { findSummaryTurn } from './hostedEvidence.ts';
import { expansionBudget } from './read.ts';

const unavailable = { state: 'unavailable' } as const;
const stale = { state: 'stale' } as const;
const maxHistoryRevalidations = 8;
const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const validateCandidate = (...args: Parameters<typeof validateHostedPublication>) =>
  validateHostedPublication(...args).pipe(Effect.catch(error =>
    error.reason === 'not-found' ? Effect.succeed(stale) : Effect.fail(error)));

export const hostedSummaryHistory = implementFeatureOperation(hostedSummaryHistoryDefinition, input =>
  Effect.gen(function* () {
    const invocation = yield* FeatureInvocation;
    const read = yield* openHostedSummaryRead(invocation);
    if (read.state !== 'enabled') return read;
    const { publication, previousPublications = [], optInRevision } = read.domain;
    const pointers = publication === undefined ? [] : [publication, ...previousPublications];
    if (input.query === undefined) {
      const pointer = pointers.find(item => input.ordinal === undefined ? item.runId === input.runId : item.ordinal === input.ordinal);
      const id = input.runId ?? pointer?.runId ?? (yield* findSummaryTurn(read.workspace, input.ordinal));
      if (!id) return unavailable;
      const value = yield* loadHostedPublication(read, id, pointer);
      if (value === null && !pointer && input.step !== undefined && input.revision === undefined) {
        const step = yield* readRetainedStep(read, id, input.step);
        if (step && (yield* hostedSummaryReadCurrent(read, invocation))) return { state: 'saved-step', step } as const;
      }
      if (value === null) return pointer === undefined ? unavailable : stale;
      if (input.revision !== undefined && input.revision !== value.revision) return stale;
      const result = yield* validateCandidate(read, value);
      if (result.state !== 'ready') return stale;
      const step = input.step === undefined ? null : yield* readHostedStep(value, input.step);
      if (!(yield* hostedSummaryReadCurrent(read, invocation))) return stale;
      if (input.step !== undefined && step === null) return unavailable;

      const cited = new Set((step ?? value).statements.flatMap(({ sourceKeys }) => sourceKeys));
      const budget = expansionBudget(input.maxChars ?? maxHistoryExcerpt);
      let truncated = false;
      const excerpts: { key: string; text: string }[] = [];
      const response = { state: 'ready', summary: result.summary, completedAt: result.completedAt, ...(step && { step }), excerpts, truncated: false } as const;
      let remainingBytes = PLUGIN_OPERATION_MAX_BYTES - wireBytes(response);
      if (remainingBytes < 0) return unavailable;
      for (const { citation: { key }, text } of result.sources) {
        if (!cited.has(key)) continue;
        const overhead = wireBytes({ key, text: '' }) + 1;
        // A UTF-16 code unit can take six bytes when escaped in JSON.
        const wireChars = Math.max(0, Math.floor((remainingBytes - overhead) / 6));
        const excerpt = summaryExcerpt(text, budget(Math.min(maxSourceExcerpt, text.length, wireChars)));
        if (excerpt.length < text.length) truncated = true;
        if (excerpt) {
          const entry = { key, text: excerpt };
          remainingBytes -= wireBytes(entry) + 1;
          excerpts.push(entry);
        }
      }
      return { ...response, truncated };
    }

    const terms = input.query.toLowerCase().split(/\s+/u);
    const limit = input.limit ?? maxHistoryMatches;
    let partial = previousPublications.length === maxHistoryPrevious || optInRevision === undefined;
    const summaries = [];
    let remainingBytes = PLUGIN_OPERATION_MAX_BYTES - wireBytes({ state: 'matches', summaries: [], partial: false });
    let revalidations = 0;
    for (const pointer of pointers) {
      if (summaries.length === limit) {
        partial = true;
        break;
      }
      const value = yield* loadHostedPublication(read, pointer.runId, pointer);
      if (value === null) continue;
      const text = value.statements.map(statement => statement.text).join('\n').toLowerCase();
      if (!terms.every(term => text.includes(term))) continue;
      if (revalidations === maxHistoryRevalidations) {
        partial = true;
        break;
      }
      revalidations++;
      const result = yield* validateCandidate(read, value);
      if (result.state !== 'ready') continue;
      const match = { ...pointer, statements: value.statements, coverage: result.summary.coverage };
      remainingBytes -= wireBytes(match) + 1;
      if (remainingBytes < 0) {
        partial = true;
        break;
      }
      summaries.push(match);
    }
    if (!(yield* hostedSummaryReadCurrent(read, invocation))) return stale;
    return { state: 'matches', summaries, partial } as const;
  }).pipe(Effect.catch(error => Effect.succeed(error.reason === 'stale' ? stale : unavailable))),
);
