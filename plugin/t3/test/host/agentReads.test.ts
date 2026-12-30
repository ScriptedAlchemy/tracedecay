import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { type FeatureToolDeclaration, validateFeatureReleaseState } from '@t3tools/plugin-api/feature-release';
import * as Schema from 'effect/Schema';
import { readModelReview } from '../../src/curation/assistDefinition.ts';
import { readDecisionCuration } from '../../src/curation/definition.ts';
import { traceDecayRelease } from '../../src/release.ts';
import { threadGraph, threadSurvey } from '../../src/schema.ts';

test('agent reads bind to the thread operations without granting descendant or linked access', () => {
  const release = traceDecayRelease('node.js', 'web.js');
  validateFeatureReleaseState(release);
  assert.equal(release.format, 29);
  for (const operation of [threadSurvey, threadGraph, readDecisionCuration, readModelReview]) {
    const tool: FeatureToolDeclaration | undefined = release.tools?.find(entry => entry.localId === operation.localId);
    assert.ok(tool?.access === 'read');
    assert.equal(tool.operationId, operation.localId);
    assert.equal(release.operations.find(entry => entry.localId === tool.operationId)?.scope, 'thread');
    assert.equal(tool.descendantRead, undefined);
    assert.equal(tool.linkedEnvironments, undefined);
    assert.ok(('mcp__t3-code__t3_p_tracedecay__workspace_' + tool.localId).length <= 64);
  }
});

test('survey and decision follow-ups require the original evidence and reject invalid selectors', () => {
  const survey = Schema.decodeUnknownSync(threadSurvey.input);
  const page = survey({ directory: '', offset: 0, branches: false, repository: 'selected' });
  const path = 'src/main.ts';
  assert.throws(() => survey({ ...page, locate: path, search: 'main' }));
  const graph = Schema.decodeUnknownSync(threadGraph.input);
  const request = { repository: page.repository, paths: [path], checkoutId: 'a'.repeat(64), head: 'b'.repeat(40) };
  assert.deepEqual(graph(request), request);
  assert.throws(() => graph({ ...request, checkoutId: page.repository }));
  assert.throws(() => graph({ ...request, paths: Array.from({ length: 13 }, (_, i) => 'src/' + i + '.ts') }));

  const citation = { path, worktree: 'c'.repeat(64), digest: 'd'.repeat(64) };
  const curation = Schema.decodeUnknownSync(readDecisionCuration.input);
  assert.deepEqual(curation(citation), citation);
  assert.throws(() => curation({ ...citation, verdict: 'unhelpful' }));
  const review = Schema.decodeUnknownSync(readModelReview.input);
  const binding = { ...citation, feedbackRevision: 1, decisionRevision: 2 };
  assert.deepEqual(review(binding), binding);
  assert.throws(() => review({ ...binding, feedbackRevision: 0 }));
  assert.throws(() => review({ ...binding, modelSelection: {} }));
});
