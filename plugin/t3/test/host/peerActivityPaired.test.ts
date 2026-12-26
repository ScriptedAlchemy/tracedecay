import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import type { Scope } from 'effect/Scope';
import { pairedDestination, pairedOrigin } from '../pairedActivity.mjs';

// Both endpoints run in this process on loopback, so this proves the transport
// and authorization, not a second machine. twoMachines/ runs the same cases
// between two machines.
test.skipIf(!process.env.T3_ROOT)('compares thread activity with a linked environment over T3 pairing and transport', {
  timeout: 120_000,
}, () => Effect.runPromise(Effect.gen(function* () {
  type Controls = Effect.Success<ReturnType<typeof pairedDestination>>;
  const destination = yield* pairedDestination(undefined) as Effect.Effect<Controls, unknown, Scope>;
  yield* pairedOrigin((name: keyof Controls, argument: string) => {
    const control = destination[name];
    return typeof control === 'function' ? control(argument) : control;
  }) as Effect.Effect<void, unknown, Scope>;
}).pipe(Effect.scoped)));
