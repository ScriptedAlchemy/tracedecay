import * as Schema from "effect/Schema";

export const sha256Hex = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const gitHead = Schema.NullOr(
  Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u)),
);
