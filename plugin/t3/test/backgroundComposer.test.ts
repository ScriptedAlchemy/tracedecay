import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { PluginSearchQuery } from '@t3tools/plugin-api/ui';
import { readAdoptedDecisions } from '../src/adoption/readDefinition.ts';
import { backgroundComposerCodec, prepareBackgroundComposerContext } from '../src/backgroundComposer.ts';

test('composer codec freezes only the cited bounded context and preserves identity revision', () => {
  const payload = {
    kind: 'decision' as const, localId: 'decision-search', title: 'Persist background policy',
    text: 'Use host scheduling for model work and deterministic policy locally.',
    sourceId: 'decisions/3', sourceRevision: '12:evidence:binding:checkout',
  };
  const prepared = prepareBackgroundComposerContext(payload);
  assert.deepEqual(prepared, {
    text: payload.text,
    sources: [{ sourceId: payload.sourceId, sourceRevision: payload.sourceRevision }],
  });
  const [source] = prepared.sources;
  assert.ok(source);
  assert.equal(Reflect.set(source, 'sourceId', 'mutated'), false);
  const decoded = backgroundComposerCodec.decode(payload);
  assert.deepEqual(decoded, payload);
  for (const invalid of [{ sourceRevision: '' }, { sourceId: '   ' }, { sourceRevision: ' 12' },
    { text: '\n'.repeat(40_000) }]) assert.throws(() => backgroundComposerCodec.decode({ ...payload, ...invalid }));
});

test('a live composer never accepts pasted decision text, private notes or a different thread as its source', async () => {
  const scope = { environmentId: 'here', projectId: 'project', threadId: 'thread' };
  const adoption = { digest: 'd'.repeat(64), handoffDigest: 'a'.repeat(64), collectionRevision: 2,
    revision: 1, source: { environmentId: 'archive', projectId: scope.projectId } };
  const match = { index: 5, revision: 1, id: 'decision' };
  const signal = new AbortController().signal;
  let reads = 0;
  const invoke = async (operation: unknown, { recall }: typeof readAdoptedDecisions.input.Type) => {
    assert.equal(operation, readAdoptedDecisions);
    assert.ok(recall);
    reads++;
    if (recall.query) return { ok: true, value: { state: 'matches', adoption, matches: [match] } };
    assert.deepEqual(recall, { digest: adoption.digest, index: match.index });
    return { ok: true, value: { state: 'recalled', adoption, ...match, content: 'private',
      evidenceRevision: 'current', sources: [{ threadId: 'other' }] } };
  };
  const options = { signal, scope, invoke: invoke as PluginSearchQuery };
  const { action, prepare } = backgroundComposerCodec;
  assert.ok(action);
  for (const kind of ['decision', 'summary']) {
    await assert.rejects(async () => prepare({ kind, localId: 'record', title: 'title', text: 'raw private text',
      sourceId: 'source', sourceRevision: '1' }, options));
  }
  await assert.rejects(action.search({ ...options, query: 'decision', signal: AbortSignal.abort() }));
  assert.equal(reads, 0);
  const [choice] = await action.search({ ...options, query: 'decision' });
  assert.ok(choice);
  assert.equal(reads, 1);
  await assert.rejects(async () => prepare(choice.reference, options));
  assert.equal(reads, 2);
  await assert.rejects(async () => prepare(choice.reference, { signal, scope }));
  await assert.rejects(async () => prepare(choice.reference, { ...options, signal: AbortSignal.abort() }));
  assert.equal(reads, 2);
});
