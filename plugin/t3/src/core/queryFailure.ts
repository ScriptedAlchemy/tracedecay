import * as Schema from 'effect/Schema';

// Also read directly by T3's draft code reader. Only transient failures merit
// repeating the same request without changing the input or the checkout.
export const QueryCause = Schema.Literals(['timeout', 'engine-timeout', 'stale', 'missing', 'invalid-input', 'unreadable', 'limit', 'internal']);
export const QueryFailure = Schema.Struct({
  state: Schema.Literal('unavailable'), cause: QueryCause, retryable: Schema.Boolean,
});
export const failureDetails = {
  cause: Schema.optionalKey(QueryCause), retryable: Schema.optionalKey(Schema.Boolean),
};
const retryable = (cause: typeof QueryCause.Type) => cause === 'timeout' || cause === 'engine-timeout' || cause === 'stale';
export const queryFailure = (cause: typeof QueryCause.Type): typeof QueryFailure.Type =>
  Object.freeze({ state: 'unavailable', cause, retryable: retryable(cause) });

const valid = Schema.is(QueryFailure);
export const isQueryFailure = (value: unknown): value is typeof QueryFailure.Type =>
  valid(value) && Object.keys(value).length === 3 && value.retryable === retryable(value.cause);
