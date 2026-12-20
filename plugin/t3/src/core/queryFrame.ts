import * as Schema from "effect/Schema";

export const queryFrameBytes = 65_536;
// Reserve the query-v1 envelope and numeric request ID.
export const queryResultBytes = queryFrameBytes - 64;

const encoder = new TextEncoder();
export const queryResultSize = Schema.makeFilter<unknown>(
  (value) =>
    encoder.encode(JSON.stringify(value)).byteLength <= queryResultBytes ||
    "The result exceeds the query response byte limit.",
);
