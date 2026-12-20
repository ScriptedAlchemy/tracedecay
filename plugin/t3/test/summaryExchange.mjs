import * as DateTime from 'effect/DateTime';

export const modelSelection = { instanceId: 'fixture', model: 'simulated' };
export const question = 'How do we keep the decision?';
export const answer = 'Use a persistent store.';

export function exchange(threadId, ordinal, startedAt, {
  runId = 'run-' + ordinal, input = {}, replies = [{ text: answer }], status = 'completed', extraItems = [],
} = {}) {
  const completedAt = DateTime.add(startedAt, { seconds: 1 });
  const event = (id, type, payload) => ({
    id: runId + '-' + id, type, threadId, runId, payload, occurredAt: type === 'run.created' ? startedAt : completedAt,
  });
  const run = {
    id: runId, threadId, ordinal, providerInstanceId: 'fixture', modelSelection, providerThreadId: null,
    userMessageId: runId + '-user', rootNodeId: null, activeAttemptId: null, status: 'running',
    requestedAt: startedAt, startedAt, completedAt: null, checkpointId: null, contextHandoffId: null,
  };
  const started = event('started', 'run.created', run);
  const messages = [
    { role: 'user', createdBy: 'user', creationSource: 'web', text: question, ...input },
    ...replies.map(reply => ({ role: 'assistant', createdBy: 'agent', creationSource: 'provider', ...reply })),
  ].flatMap(({ role, createdBy, creationSource, text, senderThreadId, phase, notification }, index) => {
    const id = runId + '-' + (index <= 1 ? role : `assistant-${index}`);
    const base = { threadId, runId, nodeId: null, text, updatedAt: completedAt };
    const sender = senderThreadId === undefined ? {} : { senderThreadId };
    return [
      event(id, 'message.updated', { ...base, id, role, createdBy, creationSource, attachments: [],
        streaming: false, createdAt: startedAt, ...sender, ...(notification && { notification }) }),
      event(id + '-item', 'turn-item.updated', {
        ...base, messageId: id, id: id + '-item', providerThreadId: null, providerTurnId: null, nativeItemRef: null,
        parentItemId: null, ordinal: index + 1, status: 'completed', title: null, startedAt, completedAt,
        ...(index === 0 ? { type: 'user_message', createdBy, creationSource, ...sender, attachments: [], inputIntent: 'turn_start' }
          : { type: 'assistant_message', streaming: false, phase: phase ?? 'final_answer' }),
      }),
    ];
  });
  const other = extraItems.map((item, index) => event('extra-' + index, 'turn-item.updated', {
    id: runId + '-extra-' + index, threadId, runId, nodeId: null,
    providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
    ordinal: replies.length + index + 2, status: 'completed', title: null, startedAt, completedAt, updatedAt: completedAt, ...item,
  }));
  const completed = event('completed', 'run.updated', { ...run, status, completedAt });
  const edited = event('edited', 'message.updated', { ...messages[0].payload, text: 'Changed after publication' });
  return { started, terminal: [...messages, ...other, completed], duplicate: { ...completed, id: runId + '-repeated' }, edited };
}

// The coordinator verifies the attempt against the owning projected run
// before the plugin can inspect a handoff request.
export function startAttempt(started, { attemptId, providerThreadId, messageId }) {
  const { threadId, runId, occurredAt } = started;
  const rootNodeId = runId + '-root';
  return [
    { ...started, payload: { ...started.payload, userMessageId: messageId,
      activeAttemptId: attemptId, providerThreadId, rootNodeId } },
    { type: 'run-attempt.created', id: 'started-' + attemptId, threadId, runId, occurredAt,
      payload: { id: attemptId, runId, attemptOrdinal: 1, rootNodeId,
        providerInstanceId: started.payload.providerInstanceId, providerThreadId,
        providerTurnId: null, reason: 'initial', status: 'running', startedAt: occurredAt, completedAt: null } },
  ];
}
