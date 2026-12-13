export const SUMMARY_SOURCE_FRAME_BYTES = 128;

export interface SummaryPlanSourceRange {
  readonly bytes: number;
  readonly covered: boolean;
  readonly endsReply: boolean;
  readonly fragment: boolean;
}

export interface SummaryPlanInput {
  readonly ranges: readonly SummaryPlanSourceRange[];
  readonly rootDepths: readonly number[];
  readonly maxBytes: number;
  readonly maxSources: number;
  readonly fanIn: number;
  readonly closed?: boolean;
}

export interface SummaryPlanLeaf {
  start: number;
  end: number;
}

export interface SummaryPlan {
  leaves: SummaryPlanLeaf[];
  rollups: number[];
}

export interface TextSummarySource {
  readonly text: string;
  readonly covered?: boolean;
  readonly endsReply?: boolean;
  readonly fragment?: boolean;
}

export interface TextSummaryPlanInput {
  readonly sources: readonly TextSummarySource[];
  readonly rootDepths: readonly number[];
  readonly maxBytes: number;
  readonly maxSources: number;
  readonly fanIn: number;
}

const utf8Encoder = new TextEncoder();

export function summarySourceByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength + SUMMARY_SOURCE_FRAME_BYTES;
}

export function planTextSummaries(input: TextSummaryPlanInput): SummaryPlan | undefined {
  return planSummaries({
    ranges: input.sources.map(source => ({
      bytes: summarySourceByteLength(source.text),
      covered: source.covered ?? false,
      endsReply: source.endsReply ?? false,
      fragment: source.fragment ?? false,
    })),
    rootDepths: input.rootDepths,
    maxBytes: input.maxBytes,
    maxSources: input.maxSources,
    fanIn: input.fanIn,
  });
}

// The hosted planner receives redacted source sizes. Use the LCM byte bound when
// exact tokenizer input is unavailable. Keep small open tails for the next pass.
export function planSummaries({ ranges, rootDepths, maxBytes, maxSources, fanIn, closed = false }: SummaryPlanInput): SummaryPlan | undefined {
  const leaves: SummaryPlanLeaf[] = [];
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
    if (end === ranges.length && !closed && !fragment && end - start < 8) break;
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
