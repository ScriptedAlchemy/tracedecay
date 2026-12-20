import * as Effect from 'effect/Effect';
import * as Stream from 'effect/Stream';
import { readFrames, replyFor, writeFrames } from '../../src/core/stdioFrames.ts';

function handle(frame) {
  const failureMethod = frame.kind === 'notification' ? 'explode' : 'fail';
  return frame.method === failureMethod
    ? Effect.fail({ code: -32000, message: 'failed' })
    : Effect.succeed({ method: frame.method, params: frame.params });
}

const write = writeFrames(process.stdout);
const serve = Stream.runForEach(readFrames(process.stdin), frame => Effect.gen(function* () {
  const outcome = frame.kind === 'request' || frame.kind === 'notification'
    ? yield* Effect.match(handle(frame), {
      onSuccess: result => ({ result }),
      onFailure: error => ({ error }),
    })
    : undefined;
  const reply = replyFor(frame, outcome);
  if (reply !== undefined) yield* write(reply);
}));

await Effect.runPromise(serve.pipe(Effect.catchIf(
  error => error._tag === 'FrameWriteError' && error.reason === 'closed',
  () => Effect.sync(() => { process.stdin.destroy(); }),
)));
