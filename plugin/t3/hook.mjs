// The command hosts start for each provider event:
//   tracedecay <checkout> --hook <provider> [--history <file>] < event.json
// Hosts stop a hook after five seconds. On a busy machine most of that time
// went to loading modules a hook never uses, so standalone.mjs and the npm
// launcher load this module alone for a hook. test/hookModules.mjs lists the
// modules it may load. The package ships it as one file with the parts of
// Effect it uses.
import { parseArgs } from 'node:util';
import * as Effect from 'effect/Effect';
import { captureHook } from './src/core/providerHook.ts';
import { runCli } from './src/core/exitStatus.ts';
import { readStdin } from './src/core/stdinFrame.mjs';
import { ConversationError } from './src/lcm/standaloneConversation.ts';
import { conversationFrameBytes } from './src/standaloneHistory.ts';

const invalidInput = () => new ConversationError({ reason: 'invalid-input' });

const hookRecovery = {
  denied: 'Check the checkout root and private history file. Use capture-status for this provider and session to verify consent.',
  unavailable: 'Check TRACEDECAY_HOOK_HISTORY. For a new private history, use capture-grant only for a session you want to record.',
  'invalid-input': 'Use an absolute TRACEDECAY_HOOK_HISTORY path and check the native event format.',
  'invalid-record': 'Keep the damaged history intact. Export readable exchanges and choose a separate private history file.',
  conflict: 'History is busy. Check capture-status after the other writer finishes.',
  stale: 'Check capture-status and the existing event before resubmitting. This delivery may be a duplicate.',
};

function nativeHookError(provider, history, error) {
  if ((provider !== 'codex' && provider !== 'pi') || error.diagnostic) return error;
  const recovery = !history && error.reason === 'denied'
    ? 'To record events, set TRACEDECAY_HOOK_HISTORY to an absolute private file outside the checkout.'
    : hookRecovery[error.reason];
  return recovery ? { ...error, diagnostic: { recovery } } : error;
}

// The arguments of a well-formed hook invocation, or undefined. Anything else,
// including a malformed hook invocation, takes the full command path, which
// reports usage errors. Its option table gives --hook and --history the same
// types, so both parse these arguments alike.
export function hookInvocation(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true, tokens: true,
      options: { hook: { type: 'string' }, history: { type: 'string' } },
    });
  } catch {
    return undefined;
  }
  const { positionals, values, tokens } = parsed;
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (values.hook === undefined || positionals.length !== 1 || new Set(flags).size !== flags.length ||
      values.history === '' || values.history === ':memory:') return undefined;
  return { root: positionals[0], history: values.history, provider: values.hook };
}

export async function runHook({ root, history, provider }, streams) {
  const file = history ?? process.env.TRACEDECAY_HOOK_HISTORY;
  const program = Effect.scoped(Effect.gen(function* () {
    const frame = yield* Effect.tryPromise({
      try: signal => readStdin(signal, conversationFrameBytes, invalidInput), catch: invalidInput,
    });
    return yield* captureHook(root, file, provider, frame);
  }));
  if (history !== undefined) return runCli(program, streams);
  // Native hooks must not interpret a receipt as model guidance or a decision.
  const delivery = program.pipe(Effect.asVoid, Effect.mapError(error => nativeHookError(provider, file, error)));
  const status = await runCli(delivery, { ...streams, stdout: streams.stderr });
  if (status === 0 && provider === 'kiro') streams.stdout.write('{}\n');
  return status;
}

// Runs a hook invocation and sets the exit status. Returns false for any other
// command, which the caller then runs in full.
export async function runHookCommand(args) {
  const invocation = hookInvocation(args);
  if (!invocation) return false;
  const code = await runHook(invocation, { stdout: process.stdout, stderr: process.stderr });
  // As in application.mjs: after a second signal, do not wait for a stuck finalizer.
  if (code >= 128) process.exit(code);
  process.exitCode = code;
  return true;
}
