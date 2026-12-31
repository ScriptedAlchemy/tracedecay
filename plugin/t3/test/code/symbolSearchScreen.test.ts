import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { EnvironmentId, ProjectId } from '@t3tools/contracts';
import type { PluginScreenParameters } from '@t3tools/plugin-api/feature';
import { FeatureServiceError, FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { HostedEngineCodeResult } from '../../src/core/projectCode.ts';
import { queryFailure } from '../../src/core/queryFailure.ts';
import { readSymbolSearchScreen, symbolSearchScreen } from '../../src/symbolSearchDefinition.ts';
import { projectSymbolSearchScreen } from '../../src/symbolSearchScreen.ts';

const project = { type: 'project', environmentId: EnvironmentId.make('local'), projectId: ProjectId.make('sample') } as const;
type Invocation = FeatureServiceInvocation['Service'];
const screenId = symbolSearchScreen.localId;

async function open(parameters: PluginScreenParameters, queryProjectRoot?: Invocation['queryProjectRoot'],
  scope: Invocation['scope'] = project) {
  const request = Schema.decodeUnknownSync(readSymbolSearchScreen.input)({ screenId, parameters });
  const read = projectSymbolSearchScreen.handle(request).pipe(Effect.provideService(FeatureServiceInvocation, {
    scope, principal: { sessionId: 'search' }, pluginId: 'tracedecay/workspace', consumerPluginId: 'tracedecay/workspace',
    ...(queryProjectRoot && { queryProjectRoot }),
  }));
  const view = Schema.decodeUnknownSync(readSymbolSearchScreen.output)(await Effect.runPromise(read as Effect.Effect<unknown, unknown>));
  return view.sections.flatMap(section => section.items);
}

const match = (name: string, path: string, startLine: number, score: number) => ({
  symbol: {
    id: path + '#' + startLine, name, qualifiedName: path + '::' + name, kind: 'function', language: 'typescript',
    path, startLine, endLine: startLine, startColumn: 0, endColumn: 20, signature: null, isExported: true,
  },
  score, highlights: [],
});
const answer = {
  operation: 'search', checkoutPath: '/private/sample',
  matches: [match('load', 'src/z.ts', 7, 4), match('loadData', 'src/a.ts', 2, 3)],
  nodes: [], edges: [], files: [], unresolvedReferences: [], sourceDigests: [], stats: null,
  selection: { state: 'not-required', candidates: [] },
  coverage: {
    state: 'partial', catalogRevision: 'fixture', relationSemantics: 'static-candidates', columnEncoding: 'utf16-code-units',
    languages: ['typescript'], filesListed: 3, filesIndexed: 2, filesSkipped: 1, filesUnsupported: 0, filesFailed: 0,
    pendingReferences: 0, resultLimitReached: false, limitations: [],
  },
  index: { state: 'partial', indexedCommit: null, headCommit: null, generation: 1, indexedAt: null, changedFiles: 0, changedPaths: [] },
} satisfies typeof HostedEngineCodeResult.Type;

test('Find symbol searches the project checkout and shows ranked locations without the checkout path', async () => {
  const form = await open({}, () => assert.fail('Opening the form searched the checkout'));
  const input = form.find(item => item.kind === 'text-input');
  assert.ok(input && form.some(item => item.kind === 'submit'));
  const items = await open({ [input.id]: '  load ' }, (worker, resource, request) => {
    assert.deepEqual([worker, resource, request], ['project', 'engine', { projectCode: { operation: 'search', text: 'load', limit: 10 } }]);
    return Effect.succeed(answer);
  });
  assert.deepEqual(items.flatMap(item => item.kind === 'text' && item.presentation
    ? [[item.text, item.presentation.detail]] : []), [
    ['load · function', 'src/z.ts:7'], ['loadData · function', 'src/a.ts:2'],
  ]);
  assert.doesNotMatch(JSON.stringify(items), /private/);
});

test('scope overrides and invalid names never reach the worker', async () => {
  const unexpected = () => assert.fail('Invalid search reached the worker');
  await assert.rejects(open({ query: 'load', projectId: 'other' }, unexpected), { message: /symbol name/ });
  await assert.rejects(open({ query: 'load' }, unexpected, { type: 'environment', environmentId: project.environmentId }),
    { message: /project/ });
  for (const query of ['   ', 'x'.repeat(129)]) {
    assert.ok((await open({ query }, unexpected)).some(item => item.kind === 'text' && item.tone === 'danger'));
  }
});

test('unavailable and invalid searches replace results with a problem, distinct from no matches', async () => {
  const search = { query: 'load' };
  const empty = await open(search, () => Effect.succeed({ ...answer, matches: [] }));
  assert.ok(empty.some(item => item.kind === 'text' && item.text.includes('No matches')));
  const reading = await open(search, () => Effect.succeed({ ...answer, matches: [], index: { ...answer.index, state: 'indexing' } }));
  assert.ok(reading.some(item => item.kind === 'text' && item.text.includes('Still reading this checkout')));
  for (const items of [
    await open(search),
    await open(search, () => Effect.fail(new FeatureServiceError({ reason: 'unavailable' }))),
    await open(search, () => Effect.succeed(queryFailure('stale'))),
    await open(search, () => Effect.succeed({
      ...answer, matches: [], index: { ...answer.index, state: 'unindexed' },
      coverage: { ...answer.coverage, state: 'unavailable', filesIndexed: 0, filesUnsupported: 3 },
    })),
    await open(search, () => Effect.succeed({ ...answer, operation: 'symbols' })),
    await open(search, () => Effect.succeed({ ...answer, matches: [match('load', '../outside.ts', 3, 4)] })),
  ]) {
    assert.ok(items.some(item => item.kind === 'text' && item.tone === 'danger'));
    assert.doesNotMatch(JSON.stringify(items), /No matches|\.ts:/);
  }
});
