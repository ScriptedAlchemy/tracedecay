// Every model test must exercise the engine it models. The Blood compiler
// lists the model tests and the transitive callers of each production function,
// so a test that only checks a copy against its oracle is caught here.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { basename } = require('node:path');
const { test } = require('node:test');

const FIXTURE = 'subjects_model_tests.blood';

const read = name => {
  const path = process.env[name];
  assert.ok(path, `Set ${name} to an output of //engine/blood:model_reach`);
  return JSON.parse(readFileSync(path, 'utf8'));
};

/** The model tests that reach no production function, by file. */
function withoutSubject(tests, callers) {
  // One symbol prints a single answer, several print them as items.
  const answers = callers.items ?? [callers];
  assert.ok(answers.length > 0, 'the compiler listed no production function');
  const reached = new Set();
  for (const answer of answers) {
    for (const caller of answer.callers) if (caller.kind === 'test') reached.add(caller.name);
  }
  return tests
    .filter(entry => entry.kind === 'test' && !reached.has(entry.name))
    .map(entry => `${basename(entry.file)}: ${entry.name.replace(/^engine\./, '')}`);
}

const tests = read('TRACEDECAY_MODEL_TESTS');
const callers = read('TRACEDECAY_PRODUCTION_CALLERS');
const shipped = tests.filter(entry => basename(entry.file) !== FIXTURE);

test('every model test reaches production code', () => {
  assert.ok(shipped.length > 0, 'the compiler listed no model test');
  assert.deepEqual(withoutSubject(shipped, callers), []);
});

test('a copy, or a helper that nothing calls, gives a model no subject', () => {
  const fixture = tests.filter(entry => basename(entry.file) === FIXTURE);
  assert.deepEqual(withoutSubject(fixture, callers).sort(), [
    `${FIXTURE}: a copy of production code checked against its oracle has no subject`,
    `${FIXTURE}: production code in a helper that nothing calls lends no subject`,
  ]);
});
