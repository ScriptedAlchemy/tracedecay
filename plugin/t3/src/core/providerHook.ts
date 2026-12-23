import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { captureCursor, ConversationError, conversationId, exchangeRequest, hash } from '../lcm/standaloneConversation.ts';
import { captureHistory, parseHistoryFrame } from '../standaloneHistory.ts';
import { redactCredentials } from './credentials.ts';
import { isRetainableMessage, maxMessageCharacters } from './messageText.ts';
import { checkoutIdentity, queryCheckout } from './standaloneIdentity.ts';

const id = conversationId;
const location = Schema.String.check(Schema.makeFilter(isAbsolute));
const base = { session_id: id, cwd: location };
const optionalId = Schema.optionalKey(id);
// Delivered text may end in half of a surrogate pair when a host truncates it
// in UTF-16 units. The delivery is still an event: unretainable text becomes a
// withheld evidence gap below instead of refusing the whole delivery.
const optionalText = Schema.optionalKey(Schema.NullOr(Schema.String));
const invalid = () => new ConversationError({ reason: 'invalid-input' });
const denied = () => new ConversationError({ reason: 'denied' });

interface Observation {
  readonly cwd: string;
  readonly sessionId: string;
  readonly event: string;
  readonly nativeId?: string | undefined;
  readonly message?: { readonly id: 'prompt'; readonly role: 'user'; readonly text: string }
    | { readonly id: 'last_assistant_message'; readonly role: 'assistant'; readonly text: string } | undefined;
}

function adapter<A>(schema: Schema.Decoder<A>, project: (value: A) => Observation) {
  const decode = Schema.decodeUnknownEffect(schema);
  return (value: unknown) => decode(value).pipe(Effect.mapError(invalid), Effect.map(project));
}

const prompt = (text: string | null | undefined) =>
  text?.trim() ? { id: 'prompt', role: 'user', text } as const : undefined;
const assistant = (text: string | null | undefined) =>
  text?.trim() ? { id: 'last_assistant_message', role: 'assistant', text } as const : undefined;

const turn = {
  ...base, tool_use_id: optionalId, agent_id: optionalId, last_assistant_message: optionalText,
};
const turnEvents = ['SessionStart', 'PostCompact', 'SubagentStart', 'PostToolUse', 'Stop'] as const;

const codexInput = Schema.Struct({
  ...turn, hook_event_name: Schema.Literals([...turnEvents, 'UserPromptSubmit']), turn_id: optionalId, prompt: optionalText,
});

function turnObservation(e: typeof codexInput.Type, turnId: string | undefined): Observation {
  return {
    cwd: e.cwd, sessionId: e.session_id, event: e.hook_event_name,
    nativeId: e.hook_event_name === 'PostToolUse' ? e.tool_use_id :
      e.hook_event_name === 'SubagentStart' ? e.agent_id : turnId,
    message: e.hook_event_name === 'UserPromptSubmit' ? prompt(e.prompt) :
      e.hook_event_name === 'Stop' ? assistant(e.last_assistant_message) : undefined,
  };
}

const absent = Schema.optionalKey(Schema.Never);
const eventLocation = Schema.optionalKey(Schema.Struct({ directory: location }));
const openCodeTool = Schema.Struct({
  id, sessionID: id, tool: id, messageID: id, location: eventLocation,
  type: absent, data: absent, durable: absent,
});
const openCodeBoundary = Schema.Struct({
  id, location: eventLocation, sessionID: absent, tool: absent, messageID: absent,
  type: Schema.Literals(['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted']),
  data: Schema.Struct({ sessionID: id }),
  durable: Schema.optionalKey(Schema.Struct({ aggregateID: id, seq: captureCursor, version: captureCursor })),
}).check(Schema.makeFilter(e => !e.durable || e.durable.aggregateID === e.data.sessionID));

const providers = {
  claude: adapter(Schema.Struct({
    ...turn, hook_event_name: Schema.Literals(turnEvents), prompt_id: optionalId,
  }), e => turnObservation(e, e.prompt_id)),
  codex: adapter(codexInput, e => turnObservation(e, e.turn_id)),
  cursor: adapter(Schema.Struct({
    hook_event_name: Schema.Literals(['sessionStart', 'sessionEnd', 'postToolUse', 'preCompact', 'afterFileEdit',
      'afterShellExecution', 'workspaceOpen', 'stop']),
    conversation_id: id, workspace_roots: Schema.Tuple([location]), generation_id: optionalId, tool_use_id: optionalId,
  }), e => ({
    cwd: e.workspace_roots[0], sessionId: e.conversation_id, event: e.hook_event_name,
    nativeId: e.hook_event_name === 'stop' ? e.generation_id : e.tool_use_id,
  })),
  kiro: adapter(Schema.Struct({
    ...base, hook_event_name: Schema.Literal('userPromptSubmit'), prompt: optionalText,
  }), e => ({ cwd: e.cwd, sessionId: e.session_id, event: e.hook_event_name, message: prompt(e.prompt) })),
  kimi_code: adapter(Schema.Struct({
    ...base, hook_event_name: Schema.Literals(['PostToolUse', 'Stop']), tool_call_id: optionalId,
  }), e => ({ cwd: e.cwd, sessionId: e.session_id, event: e.hook_event_name, nativeId: e.tool_call_id })),
  droid: adapter(Schema.Struct({
    ...base, hook_event_name: Schema.Literals(['SessionStart', 'Stop']), message_id: optionalId,
  }), e => ({ cwd: e.cwd, sessionId: e.session_id, event: e.hook_event_name, nativeId: e.message_id })),
  pi: adapter(Schema.Struct({
    ...base, hook_event_name: Schema.Literals(['session_start', 'agent_end']), id,
  }), e => ({ cwd: e.cwd, sessionId: e.session_id, event: e.hook_event_name, nativeId: e.id })),
  opencode: adapter(Schema.Struct({
    directory: location,
    event: Schema.Union([openCodeTool, openCodeBoundary]),
  }).check(Schema.makeFilter(({ directory, event }) =>
    !event.location || event.location.directory === directory)), ({ directory, event }) => event.type === undefined
    ? { cwd: directory, event: 'execute.after', sessionId: event.sessionID,
        nativeId: hash([event.messageID, event.id, event.tool]) }
    : { cwd: directory, event: event.type, sessionId: event.data.sessionID,
        nativeId: event.durable ? event.durable.seq + ':' + hash([event.id, event.durable.version]) : hash(event.id) }),
};

export const hookProvider = Schema.Literals(Object.keys(providers) as (keyof typeof providers)[]);
const validRecord = Schema.is(exchangeRequest);

// Codex, Cursor, Droid and Kimi kill most hooks after five seconds, and a
// killed hook reports nothing. The process clock starts when the host launches
// the hook, so this leaves time to recheck the checkout, commit and answer.
const lastWaitMs = 4_000;
// A delivery that gave up on the lock may still find its native event saved by
// another delivery of it. It stops looking at this time on the process clock,
// which still leaves time to answer before the host stops it.
const answerByMs = 4_300;

export const captureHook = Effect.fn('TraceDecay.captureHook')(function* (
  root: string, history: string | undefined, provider: unknown, frame: Uint8Array,
) {
  if (!Schema.is(hookProvider)(provider)) return yield* invalid();
  if (!history) return yield* denied();
  if (!isAbsolute(history)) return yield* invalid();
  const payload = yield* parseHistoryFrame(frame);
  const { cwd, sessionId, event, nativeId, message } = yield* providers[provider](payload);
  const directory = yield* Effect.tryPromise({ try: () => realpath(dirname(history)), catch: denied });
  const file = join(directory, basename(history));
  let admitted = false;
  const checkout = Effect.gen(function* () {
    const { root: physical, checkoutId } = yield* (admitted ? queryCheckout(root) : checkoutIdentity(root));
    const eventDirectory = yield* Effect.tryPromise({ try: () => realpath(cwd), catch: denied });
    if (eventDirectory !== physical) return yield* denied();
    const path = relative(physical, directory);
    const outside = isAbsolute(path) || path === '..' || path.startsWith('..' + sep);
    if (!outside) return yield* denied();
    admitted = true;
    return checkoutId;
  });

  const session = { provider, sessionId };
  const runId = (key: string) => {
    const reference = event + ':' + key;
    return Schema.is(conversationId)(reference) ? reference : event + ':digest:' + hash(key);
  };
  // A legacy OpenCode ID can itself be any digest or sequence-prefixed string.
  const nativeRunId = nativeId && runId((provider === 'opencode' ? 'member:' : 'id:') + nativeId);
  // Redact before anything opens the history for writing. Digests and receipts
  // then cover only the stored text.
  const retained = message && isRetainableMessage(message.text)
    ? { ...message, text: redactCredentials(message.text) } : undefined;
  const redacted = retained !== undefined && retained.text !== message?.text;
  return yield* captureHistory(file, session, checkout, ({ cursor, consentRevision }) => {
    const run = { ...session, runId: nativeRunId ?? runId('cursor:' + cursor), revision: null, cursor, consentRevision };
    const record = retained && { ...run, operation: 'record', messages: [retained] };
    const gap = !message ? 'source-unavailable' :
      message.text.length > maxMessageCharacters || (record && !redacted) ? 'source-truncated' : 'source-withheld';
    return record && validRecord(record) ? record : { ...run, operation: 'capture-gap', gap };
  }, provider === 'opencode' ? nativeRunId : undefined, lastWaitMs,
  nativeRunId === undefined ? undefined : { runId: nativeRunId, answerBy: answerByMs });
});
