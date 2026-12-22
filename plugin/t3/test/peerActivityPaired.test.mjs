import { test } from 'node:test';
import * as Effect from 'effect/Effect';
import { pairedDestination, pairedOrigin } from './pairedActivity.mjs';

// Both endpoints run in this process on loopback, so this proves the transport
// and authorization, not a second machine. twoMachines/ runs the same cases
// between two machines.
test('compares thread activity with a linked environment over T3 pairing and transport', {
  skip: !process.env.T3_ROOT && 'Set T3_ROOT to run the paired transport fixture.',
  timeout: 120_000,
}, () => Effect.runPromise(Effect.gen(function* () {
  const destination = yield* pairedDestination();
  yield* pairedOrigin((name, argument) => {
    const control = destination[name];
    return typeof control === 'function' ? control(argument) : control;
  });
}).pipe(Effect.scoped)));
