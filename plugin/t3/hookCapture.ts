// The part of a hook that records an event. hook.ts loads it only when there is
// a history to write.
import * as Effect from 'effect/Effect';
import { explainsRecovery } from './src/core/hookProviders.ts';
import { captureHook } from './src/core/providerHook.ts';
import { runCli, type CliStreams } from './src/core/exitStatus.ts';
import { readStdin } from './src/core/stdinFrame.ts';
import { ConversationError } from './src/lcm/standaloneConversation.ts';
import { conversationFrameBytes } from './src/standaloneHistory.ts';

const invalidInput = () => new ConversationError({ reason: 'invalid-input' });

const hookRecovery: Readonly<Record<string, string | undefined>> = {
  denied: 'Check the checkout root and private history file. Use capture-status for this provider and session to verify consent.',
  unavailable: 'Check TRACEDECAY_HOOK_HISTORY. For a new private history, use capture-grant only for a session you want to record.',
  'invalid-input': 'Use an absolute TRACEDECAY_HOOK_HISTORY path and check the native event format.',
  'invalid-record': 'Keep the damaged history intact. Export readable exchanges and choose a separate private history file.',
  conflict: 'History is busy. Check capture-status after the other writer finishes.',
  stale: 'Check capture-status and the existing event before resubmitting. This delivery may be a duplicate.',
};

function nativeHookError(provider: string, error: { readonly reason: string; readonly diagnostic?: unknown }) {
  if (!explainsRecovery(provider) || error.diagnostic) return error;
  const recovery = hookRecovery[error.reason];
  return recovery ? { ...error, diagnostic: { recovery } } : error;
}

// Records one event in `file`. With `receipt` it prints what it saved.
export async function runCapture({ root, file, provider, receipt }: {
  readonly root: string; readonly file: string | undefined; readonly provider: string; readonly receipt: boolean;
}, streams: CliStreams) {
  const program = Effect.scoped(Effect.gen(function* () {
    const frame = yield* Effect.tryPromise({
      try: signal => readStdin(signal, conversationFrameBytes, invalidInput), catch: invalidInput,
    });
    return yield* captureHook(root, file, provider, frame);
  }));
  if (receipt) return runCli(program, streams);
  // Native hooks must not interpret a receipt as model guidance or a decision.
  const delivery = program.pipe(Effect.asVoid, Effect.mapError(error => nativeHookError(provider, error)));
  const status = await runCli(delivery, { ...streams, stdout: streams.stderr });
  if (status === 0 && provider === 'kiro') streams.stdout.write('{}\n');
  return status;
}
