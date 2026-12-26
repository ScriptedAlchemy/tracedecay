import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureServiceError } from '@t3tools/plugin-api/feature-services';
import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import {
  SUMMARY_SOURCE_FRAME_BYTES,
  planTextSummaries,
  summarySourceByteLength,
} from '../../src/lcm/plan.ts';
import { planSummaries, summaryPlanner } from '../../src/summaryPlan.ts';
import { prepareExchange, summaryRetry, validSummary } from '../../src/automation/summaryPolicy.ts';

test('a complete exchange fits exactly at the UTF-8 prompt limit or is withheld in full', () => {
  const message = { id: 'answer', role: 'assistant' as const, text: '🌱 "quoted"\n' };
  const initial = prepareExchange([message]);
  assert.ok(initial);
  const exact = { ...message, text: message.text + 'a'.repeat(32_000 - Buffer.byteLength(initial.prompt)) };
  const selected = prepareExchange([exact]);
  assert.ok(selected);
  assert.equal(Buffer.byteLength(selected.prompt), 32_000);
  assert.deepEqual(selected.sourceIds, ['answer']);
  assert.equal(prepareExchange([{ ...exact, text: exact.text + 'x' }]), null);
  assert.equal(prepareExchange([]), null);
});

test('a statement can cite a subset, but a whole exchange needs every ID exactly once', () => {
  const ids = ['question', 'answer'];
  for (const coverage of ['all', 'subset'] as const) {
    assert.ok(validSummary('Decision', [...ids].reverse(), ids, coverage));
    for (const bad of [[], ['question', 'question'], ['answer', 'foreign']])
      assert.equal(validSummary('Decision', bad, ids, coverage), false);
    assert.equal(validSummary('  ', ids, ids, coverage), false);
    assert.equal(validSummary('\ud800', ids, ids, coverage), false);
    assert.equal(validSummary('Decision', ['answer'], ids, coverage), coverage === 'subset');
  }
});

test('uncertain sends take precedence over deadline retries', () => {
  const deadline = { code: 'deadline', retryable: true, canReduce: true };
  assert.equal(summaryRetry({ ...deadline, sent: 'unknown' }), 'uncertain');
  assert.equal(summaryRetry({ ...deadline, sent: 'no' }), 'retry');
  assert.equal(summaryRetry({ ...deadline, sent: 'yes' }), 'reduce');
  assert.equal(summaryRetry({ ...deadline, sent: 'yes', retried: true }), 'stop');
});

const run = Effect.runPromiseWith(Context.makeUnsafe<unknown>(new Map()));

const range = { bytes: 10, covered: false, endsReply: false, fragment: false };
const plan = { ranges: [], maxSources: 24, maxBytes: 32_000, fanIn: 4, rootDepths: [] };

function textRange(text: string, flags: Partial<typeof range> = {}) {
  return { ...range, bytes: Buffer.byteLength(text) + 128, ...flags };
}

test('leaves fill uncovered stretches in order and never cross a covered range', () => {
  const gap = { ...range, covered: true };
  const ranges = [gap, range, gap, gap, ...Array(26).fill(range), gap, range];
  assert.deepEqual(planSummaries({ ...plan, ranges })?.leaves,
    [{ start: 1, end: 2 }, { start: 4, end: 28 }, { start: 28, end: 30 }]);
  assert.deepEqual(planSummaries({ ...plan, ranges: [gap, gap] }), { leaves: [], rollups: [] });
});

test('a bounded chunk cuts after the last reply that fits and leaves a small open tail', () => {
  const ranges = Array(11).fill(range);
  ranges[2] = { ...range, endsReply: true };
  ranges[8] = { ...range, endsReply: true };
  assert.deepEqual(planSummaries({ ...plan, ranges, maxBytes: 100 })?.leaves, [{ start: 0, end: 9 }]);
  assert.deepEqual(planSummaries({ ...plan, ranges: ranges.slice(0, 7) })?.leaves, []);
  assert.deepEqual(planSummaries({ ...plan, ranges: ranges.slice(0, 8) })?.leaves, [{ start: 0, end: 8 }]);
});

test('rollup starts identify adjacent groups in shallowest and then oldest order', () => {
  const rootDepths = [1, 1, 1, 1, 0, 0, 0, 0, 0];
  assert.deepEqual(planSummaries({ ...plan, rootDepths }), { leaves: [], rollups: [4, 5, 0, 1] });
  assert.deepEqual(planSummaries({ ...plan, rootDepths: [0, 0, 0] })?.rollups, []);
});

test('multibyte leaves fit the UTF-8 budget including source framing', () => {
  const halfBudgetBodyBytes = plan.maxBytes / 2;
  const multibyteCharacter = '界';
  const characterBytes = Buffer.byteLength(multibyteCharacter);
  const halfBudgetBody = multibyteCharacter.repeat(Math.floor(halfBudgetBodyBytes / characterBytes))
    + 'a'.repeat(halfBudgetBodyBytes % characterBytes);
  const large = textRange(halfBudgetBody);
  const small = textRange('a');
  const ranges = [large, large, ...Array(7).fill(small)];
  const leaves = planSummaries({ ...plan, ranges })?.leaves;
  assert.ok(leaves);
  assert.deepEqual(leaves, [{ start: 0, end: 1 }, { start: 1, end: 9 }]);
  for (const { start, end } of leaves) {
    assert.ok(ranges.slice(start, end).reduce((bytes, source) => bytes + source.bytes, 0) <= plan.maxBytes);
  }
});

test('a UTF-8 cut can leave a short tail that a character budget would summarize', () => {
  const texts = [...Array(4).fill('界'.repeat(5_000)), ...Array(4).fill('a')];
  const withBytes = texts.map(text => textRange(text));
  const withCodeUnits = texts.map(text => ({ ...range, bytes: text.length + 128 }));
  assert.deepEqual(planSummaries({ ...plan, ranges: withBytes })?.leaves, [{ start: 0, end: 2 }]);
  assert.deepEqual(planSummaries({ ...plan, ranges: withCodeUnits })?.leaves, [{ start: 0, end: 8 }]);
});

test('a long source finishes even when only its short fragment suffix remains', () => {
  const first = textRange('界'.repeat(6_000), { fragment: true });
  const suffix = textRange('界', { fragment: true, endsReply: true });
  const ranges = [first, first, suffix];
  assert.deepEqual(planSummaries({ ...plan, ranges })?.leaves, [{ start: 0, end: 1 }, { start: 1, end: 3 }]);
  const covered = { ...first, covered: true };
  assert.deepEqual(planSummaries({ ...plan, ranges: [covered, covered, suffix] })?.leaves,
    [{ start: 2, end: 3 }]);
});

test('oversized ranges return a typed service rejection', async () => {
  const oversized = textRange('界'.repeat(6_000));
  const failure = await run(Effect.scoped(Effect.gen(function* () {
    const invoke = yield* summaryPlanner.acquire;
    return yield* Effect.flip(invoke({ ...plan, maxBytes: 18_000, ranges: [range, oversized] }));
  })));
  assert.ok(failure instanceof FeatureServiceError);
  assert.equal(failure.reason, 'invalid-input');
});

test('standalone text planning uses exact UTF-8 sizes and 128-byte framing at boundaries', () => {
  assert.equal(SUMMARY_SOURCE_FRAME_BYTES, 128);
  assert.equal(summarySourceByteLength('界'), 131);

  const asciiLimits = { rootDepths: [], maxBytes: 256, maxSources: 24, fanIn: 4 };
  assert.deepEqual(
    planTextSummaries({ ...asciiLimits, sources: [{ text: 'a'.repeat(128), fragment: true }] }),
    { leaves: [{ start: 0, end: 1 }], rollups: [] },
  );
  assert.equal(
    planTextSummaries({ ...asciiLimits, sources: [{ text: 'a'.repeat(129), fragment: true }] }),
    undefined,
  );

  const utf8Limits = { rootDepths: [], maxBytes: 386, maxSources: 24, fanIn: 4 };
  assert.deepEqual(
    planTextSummaries({ ...utf8Limits, sources: [{ text: '界'.repeat(86), fragment: true }] }),
    { leaves: [{ start: 0, end: 1 }], rollups: [] },
  );
  assert.equal(
    planTextSummaries({ ...utf8Limits, sources: [{ text: '界'.repeat(87), fragment: true }] }),
    undefined,
  );
});

test('standalone text and hosted range inputs produce identical mixed-depth plans', async () => {
  const sources = [
    { text: 'opening', endsReply: true },
    { text: '界'.repeat(100), endsReply: true },
    { text: 'reply detail' },
    { text: 'already covered', covered: true },
    { text: 'fragment middle', fragment: true },
    { text: '尾', fragment: true, endsReply: true },
  ];
  const rootDepths = [3, 3, 3, 3, 1, 1, 1, 1, 0, 0, 0, 0];
  const limits = { maxBytes: 12_000, maxSources: 4, fanIn: 4 };
  const ranges = sources.map(source => ({
    bytes: summarySourceByteLength(source.text),
    covered: source.covered ?? false,
    endsReply: source.endsReply ?? false,
    fragment: source.fragment ?? false,
  }));
  const expected = { leaves: [{ start: 0, end: 3 }, { start: 4, end: 6 }], rollups: [8, 4, 5, 0, 1] };

  assert.deepEqual(planTextSummaries({ sources, rootDepths, ...limits }), expected);
  assert.deepEqual(planSummaries({ ranges, rootDepths, ...limits }), expected);

  const hosted = await run(Effect.scoped(Effect.gen(function* () {
    const invoke = yield* summaryPlanner.acquire;
    return yield* invoke({ ranges, rootDepths, ...limits });
  })));
  assert.deepEqual(hosted, expected);
});
