import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { inspect } from 'node:util';
import { check, compile } from 'tla';

const fileName = 'fileIsolation.tla.ts';
const source = await readFile(new URL(fileName, import.meta.url), 'utf8');
async function verify(model) {
  const compiled = await compile({ fileName, source: model });
  return check({ ...compiled, workers: 1 });
}

const result = await verify(source);
assert.equal(result.status, 'success', inspect(result.failure ?? result.violation));
console.log('File isolation explored', result.distinctStates, 'states at depth', result.depth);

// A publication that loses the healthy neighbors of a failed middle file
// must be observable. This also catches a publish action that never runs.
const broken = await verify(source.replace('sealed = true;', `
  if (result[1] !== 'indexed') saved = [false, false, false];
  sealed = true;`));
assert.equal(broken.status, 'invariant-violation');
assert.equal(broken.violation?.name, 'oneFailureCannotLoseAnotherFile');
