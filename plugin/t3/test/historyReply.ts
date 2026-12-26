import assert from 'node:assert/strict';

export function historyReply<T extends object, K extends string>(value: T, key: K) {
  const matches = (row: T): row is Extract<T, Record<K, unknown>> => key in row;
  assert.ok(matches(value), `Expected a history reply with ${key}`);
  return value;
}
