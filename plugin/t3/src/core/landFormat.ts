import * as Option from 'effect/Option';
import * as Schema from 'effect/Schema';
import type { LandClaim } from '../../../../dashboard/src/workspaces/agents/squad/village/landClaims.ts';

// How a claim is saved, in T3 and in the standalone dashboard's map file. The
// format is permanent. A reader ignores fields it does not know and keeps them
// when it saves. It never replaces a claim whose shape or layout is not its own.
const natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const positive = Schema.Int.check(Schema.isGreaterThan(0));
/** The rules that lay streets on a run of land. A claim without a number follows the first ones. */
const landLayout = 1;
const run = { band: positive, bands: positive, width: positive };
const Claim = Schema.Struct({
  gate: natural, settled: natural,
  land: Schema.Array(Schema.Struct({ ...run,
    layout: Schema.optionalKey(positive.check(Schema.isLessThanOrEqualTo(landLayout))) })),
});
const decodeClaim = Schema.decodeUnknownOption(Claim);
const decodeMark = Schema.decodeUnknownOption(Schema.Struct({ gate: natural, band: positive }));

/** A saved claim, or nothing when another release has to read it. */
export const claimIn = (saved: unknown) => Option.getOrUndefined(decodeClaim(saved));
export const markIn = (saved: unknown) => Option.getOrUndefined(decodeMark(saved));

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The claim to save, with every field that `saved` held and this release does not know. A claim only gains runs. */
export function claimOver(saved: unknown, claim: LandClaim) {
  const before = fields(saved), runs = Array.isArray(before.land) ? before.land : [];
  return { ...before, ...claim, land: claim.land.map((run, i) => ({ ...fields(runs[i]), ...run })) };
}
export const over = (saved: unknown, value: object) => ({ ...fields(saved), ...value });
