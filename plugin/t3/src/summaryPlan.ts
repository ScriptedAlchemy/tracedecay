import { FeatureServiceError, implementFeatureService, summaryPlanService } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';

type Sources = typeof summaryPlanService.input.Type;
type Plan = typeof summaryPlanService.output.Type;

// The hosted planner receives redacted source sizes. Use the LCM byte bound when
// exact tokenizer input is unavailable. Keep small open tails for the next pass.
export function planSummaries({ ranges, rootDepths, maxBytes, maxSources, fanIn }: Sources): Plan | undefined {
  const leaves: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (start < ranges.length) {
    if (ranges[start]!.covered) {
      start++;
      continue;
    }
    let end = start;
    let bytes = 0;
    let lastReply = start;
    let fragment = false;
    while (end < ranges.length && end - start < maxSources) {
      const range = ranges[end]!;
      if (range.covered || bytes + range.bytes > maxBytes) break;
      bytes += range.bytes;
      fragment ||= range.fragment;
      end++;
      if (range.endsReply) lastReply = end;
    }
    if (end === start) return undefined;
    if (end === ranges.length && !fragment && end - start < 8) break;
    // Complete an exchange before splitting a long backlog. A source divided
    // into fragments still needs a leaf for its final, possibly short, suffix.
    if (end < ranges.length && !ranges[end]!.covered && lastReply > start + 1) end = lastReply;
    leaves.push({ start, end });
    start = end;
  }
  // TraceDecay drains outstanding source work before condensing earlier leaves.
  // Prefer the shallowest adjacent siblings and preserve the recorded order.
  const groups: Array<{ start: number; depth: number }> = [];
  for (let i = 0; i + fanIn <= rootDepths.length; i++) {
    const depths = rootDepths.slice(i, i + fanIn);
    const depth = depths.reduce((a, b) => Math.max(a, b), 0);
    if (depths.filter(value => value === depth).length >= fanIn - 1)
      groups.push({ start: i, depth });
  }
  return { leaves, rollups: groups.sort((a, b) => a.depth - b.depth).map(group => group.start) };
}

export const summaryPlanner = implementFeatureService({
  localId: 'summary-plan', definition: summaryPlanService,
  acquire: Effect.succeed(Effect.fn('TraceDecay.planSummaries')(function* (input: Sources) {
    const result = planSummaries(input);
    if (!result) return yield* new FeatureServiceError({ reason: 'invalid-input' });
    return result;
  })),
});
