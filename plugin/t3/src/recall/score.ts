export type SearchCandidate = {
  readonly lexical: number;
  readonly holographic: number;
  readonly tokenOverlap: number;
  readonly trust: number;
  readonly temporalDecay: number;
  readonly reinforcement: number;
};

const float = new Float64Array(1);
const bits = new BigInt64Array(float.buffer);

function sum(a: number, b: number): readonly [number, number] {
  const value = a + b;
  const rest = value - a;
  return [value, (a - (value - rest)) + (b - rest)];
}

function product(a: number, b: number): readonly [number, number] {
  const value = a * b;
  const splitA = 134217729 * a, highA = splitA - (splitA - a), lowA = a - highA;
  const splitB = 134217729 * b, highB = splitB - (splitB - b), lowB = b - highB;
  return [value, lowA * lowB - (value - highA * highB - lowA * highB - highA * lowB)];
}

/** Rounding an inexact sum to an odd last bit keeps the final addition from rounding twice. */
function oddSum(a: number, b: number) {
  const [value, error] = sum(a, b);
  float[0] = value;
  if (error === 0 || (bits[0]! & 1n)) return value;
  bits[0]! += (error > 0) === (value > 0) ? 1n : -1n;
  return float[0]!;
}

// The Rust kernel fuses with f64::mul_add, which rounds once. Plain arithmetic rounds twice and
// can move a score across a millionth, which reorders tied facts. Boldo and Melquiond (2008).
export function multiplyAdd(a: number, b: number, c: number) {
  const [high, low] = product(a, b);
  const [carry, carryError] = sum(c, low);
  const [total, totalError] = sum(high, carry);
  return total + oddSum(carryError, totalError);
}

/** Matches project_memory_combined_score in crates/tracedecay-memory-ranking. */
export function searchScore(candidate: SearchCandidate) {
  const { lexical, tokenOverlap, holographic, trust, temporalDecay, reinforcement } = candidate;
  const relevance = multiplyAdd(lexical, 0.4, multiplyAdd(tokenOverlap, 0.3, holographic * 0.3));
  return relevance * trust * temporalDecay * reinforcement;
}
