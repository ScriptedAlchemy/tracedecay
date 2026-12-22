import { array, Boolean, capability, enumeration, Int, nullable, Null, stream, String, struct, unary } from "@fabric/application/contract";

const outcome = enumeration(["passed", "failed", "unknown", "cancelled"]);
const prior = struct({
  name: String, identity: String, state: outcome, source: String,
  attempts: array(struct({ state: outcome, exit: nullable(Int), reason: String, milliseconds: Int })),
});
const ref = struct({ id: String });
export const CI = capability("tracedecay.pr-sweep", 1, {
  startSweep: unary(struct({
    // Null reads the resumed sweep from this session. A list, even an empty one, came from the caller.
    id: String, previous: nullable(array(prior)), prs: array(Int), checks: array(String), resume: nullable(String), retry: array(String), dryRun: Boolean,
    remoteCache: nullable(struct({ address: String, instance: String, upload: Boolean })),
  }), ref),
  events: stream(struct({ id: String, after: Int }), struct({ sequence: Int, heartbeat: Boolean, message: String })),
  result: unary(ref, struct({
    state: enumeration(["running", "passed", "planned", "failed", "cancelled", "incomplete"]),
    summary: array(struct({ number: Int, state: String, detail: String, merge: String, checks: array(struct({ name: String, state: String })) })),
  })),
  // Files arrive as they settle. Reopening with the next file and offset continues an interrupted read.
  evidence: stream(struct({ id: String, file: Int, offset: Int }),
    struct({ file: Int, offset: Int, path: String, data: String, last: Boolean })),
  cancel: unary(ref, Null),
});
