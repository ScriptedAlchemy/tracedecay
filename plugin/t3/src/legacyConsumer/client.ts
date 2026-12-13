import type { FeatureClient, FeatureFailureCode } from '@t3tools/plugin-api/feature-client';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { readAdoptedDecisions, readAdoptedSummaries, type AdoptedFact, type AdoptedSummary } from '../adoption/readDefinition.ts';
import { sameAdoption, type Adoption } from '../AdoptedRead.ts';
import { readCode } from '../codeQueryDefinition.ts';
import { identity } from '../schema.ts';
import { legacyMapping, type LegacyRoute } from './catalog.ts';

/**
 * Serves fork callers through the host's generic feature client. The client
 * owns session, generation and authorization; this layer never widens a scope,
 * fills in a project or thread the caller did not name, or retries a read.
 */
export interface LegacyConsumerContext {
  /** The environment of the connected session. A fork call naming another one is refused. */
  readonly environmentId: string;
  /** The thread the caller runs in, used when a fork input has no threadId. */
  readonly threadId?: string;
}

export interface LegacyCallOptions {
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
}

export type LegacyFailureCode =
  | FeatureFailureCode | 'unsupported' | 'legacy-writer' | 'environment-mismatch' | 'thread-required'
  | 'unsupported-filter' | 'invalid-cursor' | 'not-found' | 'identity-mismatch' | 'stale' | 'retracted'
  | 'incomplete';

export type LegacyResult =
  | { readonly ok: true; readonly mapping: 'exact' | 'adopted'; readonly value: unknown }
  | { readonly ok: false; readonly code: LegacyFailureCode; readonly retryable: boolean; readonly reason?: string };

type Invoke = Pick<FeatureClient, 'invoke'>['invoke'];
type Failure = Extract<LegacyResult, { ok: false }>;
const fail = (code: LegacyFailureCode, retryable = false, reason?: string): Failure =>
  ({ ok: false, code, retryable, ...(reason !== undefined && { reason }) });
const cancelled = () => fail('cancelled', true);

const Text = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const between = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const SummaryId = Schema.String.check(Schema.isPattern(/^summary:[a-f0-9]{64}$/));
const target = { projectId: Text, environmentId: Schema.optionalKey(Text) };
const thread = { ...target, threadId: Text };
const summary = { ...thread, summaryId: SummaryId };
const inputs = {
  'code-query': Schema.Struct({ ...target, threadId: Schema.optionalKey(Text), query: Schema.Unknown }),
  'fact-list': Schema.Struct({
    ...target, status: Schema.optionalKey(Schema.Literals(['saved', 'forgotten'])),
    afterId: Schema.optionalKey(Text), limit: Schema.optionalKey(between(1, 100)),
    includeSuperseded: Schema.optionalKey(Schema.Boolean),
    sourceState: Schema.optionalKey(Schema.Literal('unavailable')),
    origin: Schema.optionalKey(Schema.Literal('assisted')),
    verdict: Schema.optionalKey(Schema.Literal('set_aside')),
  }),
  'fact-read': Schema.Struct({ ...target, factId: Text }),
  'summary-list': Schema.Struct({
    ...thread, cursor: Schema.optionalKey(SummaryId), limit: Schema.optionalKey(between(1, 20)),
    query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  }),
  'summary-describe': Schema.Struct(summary),
  'summary-expand': Schema.Struct({
    ...summary, offset: Schema.optionalKey(Count), limit: Schema.optionalKey(between(1, 24)),
    textOffset: Schema.optionalKey(Count), maxChars: Schema.optionalKey(between(2, 48_000)),
  }),
} satisfies Record<LegacyRoute, Schema.Top>;
const strict = { onExcessProperty: 'error' } as const;
const decodeQuery = Schema.decodeUnknownResult(readCode.input, strict);

// SQLite BINARY collation orders by UTF-8 bytes, which differs from UTF-16 order above U+FFFF.
const encoder = new TextEncoder();
export function compareUtf8(a: string, b: string): number {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  for (let index = 0; index < Math.min(left.length, right.length); index++)
    if (left[index] !== right[index]) return left[index]! - right[index]!;
  return left.length - right.length;
}

/** Adopted pages are read under one snapshot; at most this many pages per call. */
export const legacyMaxPages = 256;

type Request = {
  [Name in LegacyRoute]: { name: Name; input: typeof inputs[Name]['Type'] }
}[LegacyRoute];
type Page = Extract<typeof readAdoptedDecisions.output.Type | typeof readAdoptedSummaries.output.Type, { state: 'ready' }>;
type Scope = { environmentId: string; projectId: string; threadId: string };
type Read<T> = { ok: true; adoption: Adoption; items: T[] } | Failure;
function hostFailure(result: { code: FeatureFailureCode; retryable: boolean }): Failure {
  return fail(result.code, result.retryable);
}

export function createLegacyConsumer(client: Pick<FeatureClient, 'invoke'>, context: LegacyConsumerContext) {
  const invoke: Invoke = (...args) => client.invoke(...args);

  async function readAll<T extends { id: string }>(
    operation: typeof readAdoptedDecisions | typeof readAdoptedSummaries,
    pick: (value: Page) => readonly T[] | undefined, scope: Scope, options: LegacyCallOptions,
  ): Promise<Read<T>> {
    const items: T[] = [];
    const seen = new Set<string>();
    let adoption: Adoption | undefined;
    let offset = 0;
    for (let page = 0; page < legacyMaxPages; page++) {
      if (options.signal?.aborted) return cancelled();
      const input = adoption ? { offset, digest: adoption.digest } : {};
      const request = {
        scope, ...(options.signal && { signal: options.signal }),
        ...(options.deadlineMs !== undefined && { deadlineMs: options.deadlineMs }),
      };
      const result = operation === readAdoptedDecisions
        ? await invoke(identity, readAdoptedDecisions, input, request)
        : await invoke(identity, readAdoptedSummaries, input, request);
      // A result that arrives after the caller gave up is never delivered.
      if (options.signal?.aborted) return cancelled();
      if (!result.ok) return hostFailure(result);
      const value = result.value;
      if (value.state === 'unavailable') return fail('unavailable', true);
      if (value.state === 'stale') return fail('stale', true);
      if (value.state === 'retracted') return fail('retracted');
      if (value.state !== 'ready') return fail('internal');
      if (adoption ? !sameAdoption(adoption, value.adoption) : value.adoption.source.projectId !== scope.projectId)
        return adoption ? fail('stale', true) : fail('identity-mismatch');
      adoption = value.adoption;
      const rows = pick(value);
      if (!rows) return fail('internal');
      for (const item of rows) {
        if (seen.has(item.id)) return fail('identity-mismatch');
        seen.add(item.id);
        items.push(item);
      }
      if (value.next === null) return { ok: true, adoption, items };
      if (rows.length === 0 || value.next !== offset + rows.length) return fail('internal');
      offset = value.next;
    }
    return fail('incomplete', false, `More than ${legacyMaxPages} adopted pages.`);
  }

  async function route({ name, input }: Request, scope: Scope, options: LegacyCallOptions): Promise<LegacyResult> {
    switch (name) {
      case 'code-query': {
        const query = decodeQuery(input.query);
        if (Result.isFailure(query)) return fail('invalid-input');
        const result = await invoke(identity, readCode, query.success, {
          scope, ...(options.signal && { signal: options.signal }),
          ...(options.deadlineMs !== undefined && { deadlineMs: options.deadlineMs }),
        });
        if (options.signal?.aborted) return cancelled();
        if (!result.ok) return hostFailure(result);
        if (result.value.operation !== query.success.operation) return fail('identity-mismatch');
        return { ok: true, mapping: 'exact', value: result.value };
      }
      case 'fact-list': {
        if (input.sourceState !== undefined || input.origin !== undefined)
          return fail('unsupported-filter', false, 'Adoption does not record fact origin or source availability.');
        const read = await readAll<AdoptedFact>(readAdoptedDecisions, value => 'facts' in value ? value.facts : undefined, scope, options);
        if (!read.ok) return read;
        const status = input.status ?? 'saved';
        const setAside = input.verdict === 'set_aside';
        const ordered = read.items.filter(fact => fact.status === status &&
          (input.includeSuperseded === true || status === 'forgotten' || fact.supersededBy === null) &&
          (setAside ? fact.verdict !== null && fact.verdict.value !== 'standing'
            : status === 'forgotten' || fact.verdict === null || fact.verdict.value === 'standing') &&
          (input.afterId === undefined || compareUtf8(fact.id, input.afterId) > 0))
          .sort((a, b) => compareUtf8(a.id, b.id));
        const limit = input.limit ?? 50;
        const facts = ordered.slice(0, limit);
        return { ok: true, mapping: 'adopted', value: {
          facts, nextCursor: ordered.length > limit ? facts.at(-1)!.id : null, adoption: read.adoption,
        } };
      }
      case 'fact-read': {
        const read = await readAll<AdoptedFact>(readAdoptedDecisions, value => 'facts' in value ? value.facts : undefined, scope, options);
        if (!read.ok) return read;
        const fact = read.items.find(item => item.id === input.factId);
        return fact ? { ok: true, mapping: 'adopted', value: { fact, adoption: read.adoption } } : fail('not-found');
      }
      case 'summary-list':
      case 'summary-describe': {
        if (name === 'summary-list' && (input.query ?? '').trim() !== '')
          return fail('unsupported-filter', false, 'Adoption does not carry summary statements to search.');
        const read = await readAll<AdoptedSummary>(readAdoptedSummaries, value => 'summaries' in value ? value.summaries : undefined, scope, options);
        if (!read.ok) return read;
        const ordered = read.items.toSorted((a, b) => compareUtf8(a.position, b.position) || compareUtf8(a.id, b.id));
        if (name === 'summary-describe') {
          const found = ordered.find(item => item.id === input.summaryId);
          return found ? { ok: true, mapping: 'adopted', value: { summary: found, adoption: read.adoption } } : fail('not-found');
        }
        const start = input.cursor === undefined ? 0 : ordered.findIndex(item => item.id === input.cursor) + 1;
        if (start === 0 && input.cursor !== undefined) return fail('invalid-cursor');
        const limit = input.limit ?? 20;
        const summaries = ordered.slice(start, start + limit);
        return { ok: true, mapping: 'adopted', value: {
          summaries, nextCursor: start + limit < ordered.length ? summaries.at(-1)!.id : null, adoption: read.adoption,
        } };
      }
      case 'summary-expand': {
        if ((input.textOffset ?? 0) !== 0)
          return fail('unsupported-filter', false, 'Adoption verifies source digests and returns no source text.');
        const result = await invoke(identity, readAdoptedSummaries, { summaryId: input.summaryId }, {
          scope, ...(options.signal && { signal: options.signal }),
          ...(options.deadlineMs !== undefined && { deadlineMs: options.deadlineMs }),
        });
        if (options.signal?.aborted) return cancelled();
        if (!result.ok) return hostFailure(result);
        const value = result.value;
        switch (value.state) {
          case 'unavailable': return fail('unavailable', true);
          case 'stale': return fail('stale', true);
          case 'retracted': return fail('retracted');
          case 'refused': return value.reason === 'not-found' ? fail('not-found') : fail('unavailable', true, value.reason);
          case 'ready': return fail('internal');
        }
        if (value.summaryId !== input.summaryId) return fail('identity-mismatch');
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 24;
        if (offset > value.sources.length) return fail('invalid-cursor');
        const { sources, ...verified } = value;
        return { ok: true, mapping: 'adopted', value: {
          ...verified, sources: sources.slice(offset, offset + limit),
          nextOffset: offset + limit < sources.length ? offset + limit : null, text: 'not-carried',
        } };
      }
    }
  }

  /** Answers one fork call by its RPC method or MCP tool name. */
  return async function call(name: string, rawInput: unknown, options: LegacyCallOptions = {}): Promise<LegacyResult> {
    const mapping = legacyMapping(name);
    if (mapping.kind === 'legacy-writer')
      return fail('legacy-writer', false, 'Fork writers stay retired; write through the plugin\'s own commands.');
    if (mapping.kind === 'unsupported') return fail('unsupported', false, mapping.reason);
    if (options.signal?.aborted) return cancelled();
    const decoded = Schema.decodeUnknownResult(inputs[mapping.route], strict)(rawInput);
    if (Result.isFailure(decoded)) return fail('invalid-input');
    const input = decoded.success;
    // A fork call may target an environment, but never borrows another environment's access.
    if (input.environmentId !== undefined && input.environmentId !== context.environmentId)
      return fail('environment-mismatch');
    const threadId = ('threadId' in input ? input.threadId : undefined) ?? context.threadId;
    if (threadId === undefined)
      return fail('thread-required', false, 'TraceDecay reads are authorized through a thread of the named project.');
    const scope = { environmentId: context.environmentId, projectId: input.projectId, threadId };
    return route({ name: mapping.route, input } as Request, scope, options);
  };
}
