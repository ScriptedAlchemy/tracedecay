import { array, Boolean, capability, enumeration, Int, nullable, Null, stream, String, struct, unary } from "@fabric/application/contract";

const outcome = enumeration(["passed", "failed", "unknown", "cancelled"]);
const prior = struct({
  name: String, identity: String, state: outcome, source: String,
  attempts: array(struct({ state: outcome, exit: nullable(Int), reason: String, milliseconds: Int })),
});
const ref = struct({ id: String });
export const CI = capability("tracedecay.pr-sweep", 1, {
  startSweep: unary(struct({
    id: String, previous: array(prior), prs: array(Int), checks: array(String), resume: nullable(String), retry: array(String), dryRun: Boolean,
  }), ref),
  events: stream(struct({ id: String, after: Int }), struct({ sequence: Int, heartbeat: Boolean, message: String })),
  result: unary(ref, struct({
    state: enumeration(["running", "passed", "planned", "failed", "cancelled", "incomplete"]),
    summary: array(struct({ number: Int, state: String, detail: String })),
  })),
  evidence: stream(ref, struct({ path: String, data: String })),
  cancel: unary(ref, Null),
});
