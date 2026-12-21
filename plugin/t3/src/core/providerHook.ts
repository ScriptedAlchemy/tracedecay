import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { ConversationError, conversationId, exchangeRequest, hash } from '../lcm/standaloneConversation.ts';
import { conversationHistory } from '../standaloneHistory.ts';
import { isRetainableMessage, maxMessageCharacters } from './messageText.ts';
import { checkoutIdentity } from './standaloneIdentity.ts';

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
    event: Schema.Union([
      Schema.Struct({ id, sessionID: id, tool: id, messageID: id }),
      Schema.Struct({ id, type: Schema.Literals(['session.execution.succeeded', 'session.execution.failed',
        'session.execution.interrupted']), data: Schema.Struct({ sessionID: id }),
        location: Schema.optionalKey(Schema.Struct({ directory: location })),
        durable: Schema.optionalKey(Schema.Struct({ aggregateID: id })),
      }).check(Schema.makeFilter(e => !e.durable || e.durable.aggregateID === e.data.sessionID)),
    ]),
  }).check(Schema.makeFilter(({ directory, event }) =>
    !('location' in event) || event.location.directory === directory)), ({ directory, event }) => ({
    cwd: directory, nativeId: event.id, ...('type' in event
      ? { event: event.type, sessionId: event.data.sessionID }
      : { event: 'execute.after', sessionId: event.sessionID }),
  })),
};

export const hookProvider = Schema.Literals(Object.keys(providers) as (keyof typeof providers)[]);
const validRecord = Schema.is(exchangeRequest);

export const captureHook = Effect.fn('TraceDecay.captureHook')(function* (
  root: string, history: string | undefined, provider: unknown, frame: Uint8Array,
) {
  if (!Schema.is(hookProvider)(provider)) return yield* invalid();
  if (!history) return yield* denied();
  if (!isAbsolute(history)) return yield* invalid();
  const payload: unknown = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame)), catch: invalid,
  });
  const { cwd, sessionId, event, nativeId, message } = yield* providers[provider](payload);
  const directory = yield* Effect.tryPromise({ try: () => realpath(dirname(history)), catch: denied });
  const file = join(directory, basename(history));
  const checkout = Effect.gen(function* () {
    const { root: physical, checkoutId } = yield* checkoutIdentity(root);
    const eventDirectory = yield* Effect.tryPromise({ try: () => realpath(cwd), catch: denied });
    if (eventDirectory !== physical) return yield* denied();
    const path = relative(physical, directory);
    const outside = isAbsolute(path) || path === '..' || path.startsWith('..' + sep);
    if (!outside) return yield* denied();
    return checkoutId;
  });

  const session = { provider, sessionId };
  const status = yield* Effect.scoped(conversationHistory(file, { ...session, operation: 'capture-status' }, checkout));
  if (!('state' in status) || status.state !== 'enabled' || !('consentRevision' in status)) return yield* denied();
  const { cursor, consentRevision } = status;
  const key = nativeId ? 'id:' + nativeId : 'cursor:' + cursor;
  const reference = event + ':' + key;
  const runId = Schema.is(conversationId)(reference) ? reference : event + ':digest:' + hash(key);
  const run = { ...session, runId, revision: null, cursor, consentRevision };
  const record = message && isRetainableMessage(message.text) && { ...run, operation: 'record', messages: [message] };
  const gap = !message ? 'source-unavailable' :
    message.text.length > maxMessageCharacters || record ? 'source-truncated' : 'source-withheld';
  const request = record && validRecord(record) ? record : {
    ...run, operation: 'capture-gap', gap,
  };
  return yield* conversationHistory(file, request, checkout);
});
