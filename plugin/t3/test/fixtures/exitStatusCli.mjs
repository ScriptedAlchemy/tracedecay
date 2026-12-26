// Process-level fixture for test/standalone/exitStatusProcess.test.ts.
//
// Drives the real runCli entry point (including the process signal source and
// process.exit boundary) so the tests can observe exit codes, stdout/stderr
// bytes and finalizer behavior across a real child process.
//
// Usage: node exitStatusCli.mjs <mode> [markerDir]
import * as fs from 'node:fs';
import * as Effect from 'effect/Effect';
import { runCli, UsageError } from '../../src/core/exitStatus.ts';

const [mode, markerDir] = process.argv.slice(2);

// The entry point awaits runCli at top level and the long-running modes park on
// Effect.never, which owns no event-loop handle. Signal listeners alone do not
// keep Node alive either: once the loop drains, Node 26 ends the unsettled
// top-level await with code 13 before any signal arrives. A real CLI holds live
// handles (servers/watchers/sockets), so hold the loop open here the same way.
// The trailing process.exit() terminates immediately, so this interval never
// delays a normal exit.
setInterval(() => {}, 1000);

// Marker writes are synchronous on purpose: the test polls for the file to know
// the acquire/release effect has reached that point without parsing output.
const mark = name => Effect.sync(() => {
  fs.writeFileSync(`${markerDir}/${name}`, '');
});

function programFor(mode) {
  switch (mode) {
    case 'success':
      return Effect.succeed({ ok: true, n: 1 });
    case 'typed':
      return Effect.fail({ _tag: 'FeatureProjectStorageError', reason: 'conflict' });
    case 'deadline':
      return Effect.fail({
        _tag: 'DeadlineExceeded',
        stage: 'index',
        budgetMs: 50,
        elapsedMs: 75,
      });
    case 'usage':
      return Effect.fail(new UsageError({ message: 'Usage: exitStatusCli <mode>' }));
    case 'defect':
      return Effect.die(new Error('boom'));
    case 'slow': {
      // Acquire marks startup; release waits long enough for the test to send
      // the signal, then records that the finalizer completed before exit.
      const release = () => Effect.sleep('200 millis').pipe(Effect.andThen(mark('released')));
      return Effect.scoped(Effect.acquireRelease(mark('acquired'), release)
        .pipe(Effect.andThen(Effect.never)));
    }
    case 'stuck': {
      // Release announces it has started, then blocks far beyond the test's
      // bound. A second signal must abandon the wait and process.exit must
      // kill this sleep before `released` is ever written.
      const release = () => mark('releasing').pipe(
        Effect.andThen(Effect.sleep('30 seconds')),
        Effect.andThen(mark('released')),
      );
      return Effect.scoped(Effect.acquireRelease(mark('acquired'), release)
        .pipe(Effect.andThen(Effect.never)));
    }
    case 'flood':
      // Larger than a pipe buffer so an early-closed stdout reliably EPIPEs.
      return Effect.succeed({ payload: 'x'.repeat(1024 * 1024) });
    default:
      return Effect.fail(new UsageError({
        message: `Usage: exitStatusCli <mode> [markerDir]; unknown mode: ${String(mode)}`,
      }));
  }
}

// The production entry point shape: runCli resolves after output is written,
// and the entry point turns the code into the process exit status.
process.exit(await runCli(programFor(mode), { stdout: process.stdout, stderr: process.stderr }));
