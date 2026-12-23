// One half of the paired-read cases, on the machine it is started on.
//   node paired.mjs destination <port>   serves the destination on loopback
//   node paired.mjs origin               runs every case against it
// The halves talk JSON lines over stdio. run.mjs joins each one's output to the
// other's input. The paired reads themselves travel over T3's own transport.
import { createInterface } from 'node:readline';
import * as Effect from 'effect/Effect';
import { pairedDestination, pairedOrigin } from '../pairedActivity.mjs';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
// Only protocol lines may reach stdout.
console.log = console.info = console.debug = console.error;
const lines = createInterface({ input: process.stdin });

const destination = port => Effect.gen(function* () {
  const controls = yield* pairedDestination({ host: '127.0.0.1', port });
  const run = Effect.runPromiseWith(yield* Effect.context());
  send({ ready: true });
  yield* Effect.promise(async () => {
    const answers = [];
    for await (const line of lines) {
      const { id, name, argument } = JSON.parse(line);
      const control = controls[name];
      // Controls can wait on each other, so they must not queue.
      answers.push(run(typeof control === 'function' ? control(argument) : control).then(
        value => send({ id, value: value ?? null }),
        error => send({ id, error: String(error) })));
    }
    await Promise.all(answers);
  });
});

const origin = () => {
  const waiting = new Map();
  lines.on('line', line => {
    const { id, value, error } = JSON.parse(line);
    const { resolve, reject } = waiting.get(id);
    waiting.delete(id);
    if (error) reject(new Error(error));
    else resolve(value);
  });
  lines.on('close', () => {
    for (const { reject } of waiting.values()) reject(new Error('The destination stopped answering.'));
  });
  let next = 0;
  const ask = (name, argument) => Effect.promise(() => {
    const answer = Promise.withResolvers();
    waiting.set(++next, answer);
    send({ id: next, name, argument });
    return answer.promise;
  });
  return pairedOrigin(ask, name => console.error('passed: ' + name));
};

const [role, port] = process.argv.slice(2);
await Effect.runPromise(Effect.scoped(role === 'destination' ? destination(Number(port)) : origin()));
process.exit(0);
