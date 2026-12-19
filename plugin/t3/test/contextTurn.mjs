import assert from 'node:assert/strict';
import * as Effect from 'effect/Effect';
import { exchange, startAttempt } from './summaryExchange.mjs';

export function userMessage(turn, occurredAt, fields, id = 'event-' + turn.messageId) {
  const { threadId, runId, messageId, text } = turn;
  return {
    id, threadId, runId, type: 'message.updated', occurredAt,
    payload: { id: messageId, threadId, runId, nodeId: null, text, role: 'user', createdBy: 'user',
      creationSource: 'web', streaming: false, attachments: [], createdAt: occurredAt, updatedAt: occurredAt, ...fields },
  };
}

// A prompt alone cannot establish the thread, run and active attempt that own a delivery.
export const writeTurn = (host, turn, at, fields) => Effect.gen(function* () {
  const projection = yield* host.Projection.ProjectionStoreV2;
  const { threadId, runId } = turn;
  const existing = yield* projection.getRun(threadId, runId);
  const ordinal = existing?.ordinal ?? (yield* projection.getRunCount(threadId)) + 1;
  const { started } = exchange(threadId, ordinal, at, { runId });
  const [run, attempt] = startAttempt(started, turn);
  const events = [];
  if (existing) {
    // A steer can follow an edit already recorded against this run and its root node.
    assert.equal(turn.phase, 'steer');
    assert.equal(existing.activeAttemptId, turn.attemptId);
    assert.equal(existing.providerThreadId, turn.providerThreadId);
    events.push({ ...attempt, payload: { ...attempt.payload, rootNodeId: existing.rootNodeId,
      providerInstanceId: existing.providerInstanceId, startedAt: existing.startedAt } });
  } else {
    events.push(run, attempt);
  }
  events.push(userMessage(turn, at, fields));
  yield* (yield* host.Sink.EventSinkV2).write({ events });
});

export const retryTurn = (host, turn, occurredAt) => Effect.gen(function* () {
  const { threadId, runId, attemptId, providerThreadId } = turn;
  const projection = yield* host.Projection.ProjectionStoreV2;
  const run = yield* projection.getRun(threadId, runId);
  const { attempts: [previous] } = yield* projection.getRunProviderRecords(threadId, runId, run.rootNodeId);
  assert.equal(previous.id, run.activeAttemptId);
  assert.notEqual(previous.id, attemptId);
  const rootNodeId = attemptId + '-root';
  const event = { threadId, runId, occurredAt };
  yield* (yield* host.Sink.EventSinkV2).write({ events: [
    { ...event, type: 'run-attempt.updated', id: 'supersede-' + previous.id,
      payload: { ...previous, status: 'superseded', completedAt: occurredAt } },
    { ...event, type: 'run.updated', id: 'retry-' + runId,
      payload: { ...run, rootNodeId, providerThreadId, activeAttemptId: attemptId } },
    { ...event, type: 'run-attempt.created', id: 'started-' + attemptId,
      payload: { ...previous, id: attemptId, attemptOrdinal: previous.attemptOrdinal + 1, rootNodeId,
        providerThreadId, providerTurnId: null, reason: 'retry', startedAt: occurredAt } },
  ] });
});
