import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspect } from 'node:util';
import { check, compile } from 'tla';

// Check a model, then break it on purpose. A property that survives the
// broken version would also survive an action that never runs.
async function verify(fileName, [step, broken], property) {
  const source = await readFile(new URL(fileName, import.meta.url), 'utf8');
  const run = async model => check({ ...await compile({ fileName, source: model }), workers: 1 });
  const result = await run(source);
  assert.equal(result.status, 'success', inspect(result.failure ?? result.violation, { depth: null }));
  console.log(fileName, 'explored', result.distinctStates, 'states at depth', result.depth);
  assert.equal(source.split(step).length, 2, 'The broken step must exist exactly once.');
  const counterexample = await run(source.replace(step, broken));
  assert.equal(counterexample.status, 'invariant-violation');
  assert.equal(counterexample.violation?.name, property);
}

// A publication that loses the healthy neighbors of a failed middle file.
await verify('fileIsolation.tla.ts', ['sealed = true;', `
  if (result[1] !== 'indexed') saved = [false, false, false];
  sealed = true;`], 'oneFailureCannotLoseAnotherFile');

// A read that leaves a file out without saying so.
await verify('factsTransfer.tla.ts', ["states[i] = 'left out';\n    named[i] = true;", "states[i] = 'left out';"],
  'everyFileIsKeptOrNamed');

// A refresh that keeps only walks to a file's door, and strands the walker on the way to the square.
await verify('guidedWalk.tla.ts', ['walking = walking && stands();', "walking = walking && to === 'door' && opened;"],
  'aWalkEndsAtItsDestinationOrWithoutOne');
