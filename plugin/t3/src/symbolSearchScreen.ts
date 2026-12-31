import type { PluginScreenItem, PluginScreenView } from '@t3tools/plugin-api/feature';
import { implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { HostedEngineCodeResult, type ProjectCodeQuery } from './core/projectCode.ts';
import { isQueryFailure } from './core/queryFailure.ts';
import { readSymbolSearchScreen, symbolSearchScreen } from './symbolSearchDefinition.ts';

const parametersOf = Schema.decodeUnknownEffect(Schema.Struct({ query: Schema.optionalKey(Schema.String) }),
  { onExcessProperty: 'error' });
const decodeResult = Schema.decodeUnknownResult(HostedEngineCodeResult, { onExcessProperty: 'error' });
const limit = 10;
const problem = (text: string) => ({ kind: 'text', tone: 'danger', text }) as const;
const unavailable = problem('Symbol search is unavailable for this project checkout.');

function view(value: string, items: PluginScreenItem[] = []): PluginScreenView {
  return { sections: [
    {
      items: [
        { kind: 'text-input', id: 'query', label: 'Symbol name', value },
        { kind: 'submit', label: 'Search' },
      ],
      footer: 'Searches the project checkout. Your thread may use a different worktree.',
    },
    ...(items.length ? [{ items }] : []),
  ] };
}

function results(value: unknown): PluginScreenItem[] {
  if (isQueryFailure(value) && value.retryable) return [problem(value.cause === 'stale'
    ? 'The checkout changed during the search. Try again.' : 'The search timed out. Try again.')];
  const result = decodeResult(value);
  if (Result.isFailure(result) || result.success.operation !== 'search') return [unavailable];
  const { matches, coverage, index } = result.success;
  if (coverage.state === 'unavailable' || coverage.state === 'stale') return [unavailable];
  const items: PluginScreenItem[] = matches.slice(0, limit).map(({ symbol }) => {
    const location = `${symbol.path}:${symbol.startLine}`;
    return {
      kind: 'text', text: `${symbol.name} · ${symbol.kind}`,
      presentation: { detail: location.length > 512 ? '…' + location.slice(-511).toWellFormed() : location },
    };
  });
  if (coverage.resultLimitReached || matches.length > limit)
    items.push({ kind: 'text', tone: 'muted', text: 'Some matches were omitted. Try a more specific name.' });
  else if (index?.state === 'indexing')
    items.push({ kind: 'text', tone: 'muted', text: 'Still reading this checkout. Search again for more matches.' });
  else if (!items.length)
    items.push({ kind: 'text', text: 'No matches in the indexed files.' });
  else if (coverage.state === 'partial')
    items.push({ kind: 'text', tone: 'muted', text: 'Results cover only the indexed files.' });
  return items;
}

export const projectSymbolSearchScreen = implementFeatureOperation(readSymbolSearchScreen,
  Effect.fn('TraceDecay.symbolSearchScreen')(function* ({ screenId, parameters }) {
    const { scope, queryProjectRoot } = yield* FeatureServiceInvocation;
    if (scope.type !== 'project' || screenId !== symbolSearchScreen.localId)
      return yield* Effect.fail({ message: 'Open Find symbol from a project.' });
    const { query } = yield* parametersOf(parameters).pipe(Effect.mapError(() => ({ message: 'Enter a symbol name.' })));
    const text = query?.trim() ?? '';
    if (!queryProjectRoot) return view(text, [problem('Find symbol needs read access to the project files.')]);
    if (!text) return view('', query === undefined ? [] : [problem('Enter a symbol name.')]);
    if (text.length > 128) return view(text, [problem('Use a symbol name of up to 128 characters.')]);
    const projectCode = { operation: 'search', text, limit } satisfies typeof ProjectCodeQuery.Type;
    const reply = yield* Effect.result(queryProjectRoot('project', 'engine', { projectCode }));
    return view(text, Result.isSuccess(reply) ? results(reply.success) : [unavailable]);
  }));
