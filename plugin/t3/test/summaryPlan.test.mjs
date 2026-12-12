import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { planSummaries, summaryPlanner } from '../src/summaryPlan.ts';

const range = { bytes: 10, covered: false, endsReply: false, fragment: false };
const plan = { ranges: [], maxSources: 16, maxBytes: 100, fanIn: 4, rootDepths: [] };

test('small open tails wait, closed gaps and partial messages finish', () => {
  const gap = { ...range, covered: true };
  const fragment = { ...range, fragment: true };
  const ranges = [gap, range, gap, range, fragment, gap, range];
  assert.deepEqual(planSummaries({ ...plan, ranges }).leaves, [{ start: 1, end: 2 }, { start: 3, end: 5 }]);
  assert.deepEqual(planSummaries({ ...plan, ranges: [fragment] }).leaves, [{ start: 0, end: 1 }]);
  assert.deepEqual(planSummaries({ ...plan, ranges: [range] }).leaves, []);
});

test('complete replies are preferred and shallower adjacent groups are condensed first', () => {
  const ranges = Array(11).fill(range);
  ranges[2] = { ...range, endsReply: true };
  const result = planSummaries({ ...plan, ranges, rootDepths: [2, 2, 2, 1, 0, 0, 0, 0] });
  assert.deepEqual(result, { leaves: [{ start: 0, end: 3 }, { start: 3, end: 11 }], rollups: [4, 0] });
});

test('oversized ranges return a typed service rejection', async () => {
  const failure = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const invoke = yield* summaryPlanner.acquire;
    return yield* Effect.flip(invoke({ ...plan, ranges: [{ ...range, bytes: 101 }] }));
  })));
  assert.equal(failure.reason, 'invalid-input');
});
