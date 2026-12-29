import { constants } from 'node:os';
import type { Writable } from 'node:stream';
import * as Cause from 'effect/Cause';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Result from 'effect/Result';
import * as Runtime from 'effect/Runtime';

// A usage error prints its message on stderr and nothing on stdout, so a caller
// that parses stdout never mistakes a bad invocation for a result.
export class UsageError extends Data.TaggedError('UsageError')<{ readonly message: string }> {
  readonly [Runtime.errorExitCode] = 2;
}

type SignalName = 'SIGINT' | 'SIGTERM';
export type SignalSource = {
  on(event: SignalName, listener: () => void): unknown;
  off(event: SignalName, listener: () => void): unknown;
};
export type CliStreams = { stdout: Writable; stderr: Writable; signals?: SignalSource };

const EX_SOFTWARE = 70; // sysexits(3), internal software error

type Outcome = { code: number; stdout?: unknown; stderr?: string };

const cancelled = (signal: SignalName): Outcome => ({
  code: 128 + constants.signals[signal],
  stdout: { state: 'cancelled' },
});

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined;

function failure(error: unknown, cause: Cause.Cause<unknown>): Outcome {
  // The marker is a string key. A JSON result must never control the process status.
  const code = Runtime.getErrorExitCode(error instanceof Error ? error : undefined);
  if (error instanceof UsageError) return { code, stderr: `${error.message}\n` };
  const fields = record(error);
  if (fields?._tag === 'DeadlineExceeded') {
    const { stage, budgetMs, elapsedMs } = fields;
    return { code, stdout: { state: 'deadline-exceeded', stage, budgetMs, elapsedMs } };
  }
  // A typed failure keeps its evidence fields (for example a checkout
  // diagnostic or the changed citations of a stale answer) beside its state.
  if (typeof fields?.reason === 'string') {
    const { _tag, reason, [Runtime.errorExitCode]: _code, ...evidence } = fields;
    return { code, stdout: { state: reason, ...evidence } };
  }
  return defect(cause);
}

function defect(cause: Cause.Cause<unknown>): Outcome {
  return { code: EX_SOFTWARE, stdout: { state: 'internal-error' }, stderr: `${Cause.pretty(cause)}\n` };
}

// A received signal wins over whatever the interrupted program reports, so a
// cancelled run never prints a result produced while it was being torn down.
// An interruption the program raised itself has no signal, so it is a defect.
function outcome(exit: Exit.Exit<unknown, unknown>, signal: SignalName | undefined): Outcome {
  if (Exit.isSuccess(exit)) return signal ? cancelled(signal) : { code: 0, stdout: exit.value };
  const cause = exit.cause;
  if (Cause.hasDies(cause)) return defect(cause);
  if (signal) return cancelled(signal);
  const error = Cause.findError(cause);
  return Result.isSuccess(error) ? failure(error.success, cause) : defect(cause);
}

const quiet = (error: unknown) => {
  const code = record(error)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
};

// Resolves once the stream has accepted the text, or has failed. The stream
// emits 'error' after the write callback, so the listener stays until 'close'
// to keep a closed pipe from becoming an uncaught exception.
function write(stream: Writable, text: string): Promise<unknown> {
  return new Promise(resolve => {
    const ignore = () => {};
    stream.on('error', ignore);
    stream.write(text, error => {
      if (!error) {
        stream.off('error', ignore);
      } else if (stream.closed) {
        queueMicrotask(() => stream.off('error', ignore));
      } else {
        stream.once('close', () => stream.off('error', ignore));
      }
      resolve(error ?? undefined);
    });
  });
}

async function report({ code, stdout, stderr }: Outcome, streams: CliStreams) {
  if (stdout !== undefined) {
    const error = await write(streams.stdout, `${JSON.stringify(stdout)}\n`);
    if (error && !quiet(error)) await write(streams.stderr, `stdout: ${String(error)}\n`);
  }
  if (stderr !== undefined) await write(streams.stderr, stderr);
  return code;
}

// Runs one CLI invocation and returns its exit status after its output is
// written. The first SIGINT or SIGTERM interrupts the program and waits for its
// finalizers. A second signal stops waiting and reports the cancellation now.
export async function runCli(program: Effect.Effect<unknown, unknown>, streams: CliStreams): Promise<number> {
  const signals = streams.signals ?? process;
  const controller = new AbortController();
  let received: SignalName | undefined;
  let abandon!: () => void;
  const abandoned = new Promise<undefined>(resolve => { abandon = () => resolve(undefined); });
  const handler = (signal: SignalName) => () => {
    if (received) return abandon();
    received = signal;
    controller.abort();
  };
  const onInterrupt = handler('SIGINT');
  const onTerminate = handler('SIGTERM');
  signals.on('SIGINT', onInterrupt);
  signals.on('SIGTERM', onTerminate);
  let result: Outcome;
  try {
    const exit = await Promise.race([Effect.runPromiseExit(program, { signal: controller.signal }), abandoned]);
    result = exit ? outcome(exit, received) : cancelled(received!);
  } finally {
    // A signal must still terminate the process if the output consumer stalls.
    signals.off('SIGINT', onInterrupt);
    signals.off('SIGTERM', onTerminate);
  }
  return report(result, streams);
}
