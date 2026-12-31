// Every model test must exercise the engine code it models. Each model file
// names that code in a `// Subjects:` line, and the Blood compiler's call graph
// shows what each test reaches through test code alone: its own body, test
// helpers, and the model types and impls it explores. A test passes only when
// that reach includes one of its file's subjects, so a copied decision beside
// an unrelated production call is refused.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { basename } = require('node:path');
const { test } = require('node:test');

const FIXTURE = 'subjects_model_tests.blood';
// Shorter bodies, such as a model's `init`, can match by coincidence.
const COPY_MIN = 80;

const input = name => {
  const path = process.env[name];
  assert.ok(path, `Set ${name} to an output of //engine/blood:model_reach`);
  return readFileSync(path, 'utf8');
};
const lines = text => text.split('\n').filter(Boolean);
const short = name => name.replace(/^engine\./, '');

const tests = JSON.parse(input('TRACEDECAY_MODEL_TESTS'));
const callers = JSON.parse(input('TRACEDECAY_MODEL_CALLERS')).items;
const definitions = JSON.parse(input('TRACEDECAY_MODEL_DEFINITIONS')).items;
const production = new Set(lines(input('TRACEDECAY_PRODUCTION_FUNCTIONS')));
// Everything defined in a test file, with its file.
const fileOf = new Map(JSON.parse(input('TRACEDECAY_TEST_SYMBOLS')).map(entry => [entry.name, basename(entry.file)]));
const testCode = new Set(fileOf.keys());

// `./file.blood:// Subjects: a, b` from grep.
const subjects = new Map();
for (const line of lines(input('TRACEDECAY_MODEL_SUBJECTS'))) {
  const [, file, names] = line.match(/^(?:\.\/)?([^:]+):\/\/ Subjects: (.+)$/) ?? [];
  assert.ok(file, `unreadable subject line: ${line}`);
  assert.ok(!subjects.has(file), `${file} declares its subjects twice`);
  subjects.set(file, names.split(',').map(name => name.trim()).filter(Boolean));
}

// What each symbol references directly, and the impls of each test type.
const references = new Map();
const impls = new Map();
const add = (map, key, value) => (map.get(key) ?? map.set(key, new Set()).get(key)).add(value);
for (const answer of callers) {
  for (const caller of answer.callers) {
    add(references, caller.name, answer.target);
    // Exploring a model type runs its impls, which the type does not reference.
    const self = caller.kind === 'impl' && testCode.has(caller.name) && caller.name.match(/_for_([A-Za-z0-9_]+)$/);
    if (self) add(impls, `engine.${self[1]}`, caller.name);
  }
}

/** Production functions that a test reaches through test code alone. */
function reach(name) {
  const seen = new Set([name]);
  const pending = [name];
  const found = new Set();
  while (pending.length > 0) {
    const symbol = pending.pop();
    for (const next of [...(references.get(symbol) ?? []), ...(impls.get(symbol) ?? [])]) {
      if (production.has(next)) found.add(short(next));
      else if (testCode.has(next) && !seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return found;
}

/** The tests of `files` that reach none of their file's subjects. */
function withoutSubject(files) {
  const refused = [];
  for (const entry of tests) {
    const file = basename(entry.file);
    if (entry.kind !== 'test' || !files(file)) continue;
    const reached = reach(entry.name);
    if (!(subjects.get(file) ?? []).some(name => reached.has(name))) {
      refused.push(`${file}: ${short(entry.name)} reaches ${[...reached].sort().join(', ') || 'nothing'}`);
    }
  }
  return refused;
}

const body = text => {
  const code = text.replace(/\/\/[^\n]*/g, '');
  const open = code.indexOf('{\n');
  return open < 0 ? '' : code.slice(open).replace(/\s+/g, ' ').trim();
};

/** Test functions whose body repeats a production function's body. */
function copies(files) {
  const shipped = new Map();
  for (const definition of definitions) {
    if (!production.has(definition.name)) continue;
    const text = body(definition.text);
    if (text.length >= COPY_MIN) shipped.set(text, definition.name);
  }
  const found = [];
  for (const definition of definitions) {
    if (!testCode.has(definition.name) || !files(fileOf.get(definition.name))) continue;
    const original = shipped.get(body(definition.text));
    if (original) found.push(`${short(definition.name)} copies ${short(original)}`);
  }
  return found;
}

const shipped = file => file !== FIXTURE;
const fixture = file => file === FIXTURE;

test('every model file names production subjects that its tests reach', () => {
  const files = new Set(tests.map(entry => basename(entry.file)));
  assert.ok(files.size > 1, 'the compiler listed no model test');
  for (const file of files) {
    const names = subjects.get(file);
    assert.ok(names?.length, `${file} has no "// Subjects:" line`);
    const reached = new Set();
    for (const entry of tests) if (basename(entry.file) === file) for (const name of reach(entry.name)) reached.add(name);
    for (const name of names) {
      assert.ok(production.has(`engine.${name}`), `${file}: subject ${name} is not a production function`);
      assert.ok(reached.has(name), `${file}: no test reaches its subject ${name}`);
    }
  }
});

test('every model test reaches a subject of its file', () => {
  assert.deepEqual(withoutSubject(shipped), []);
});

test('no model copies a production function', () => {
  assert.deepEqual(copies(shipped), []);
});

test('a copy, a copy beside unrelated production code, or an uncalled helper has no subject', () => {
  assert.deepEqual(withoutSubject(fixture).map(line => line.replace(/ reaches .*/, '')).sort(), [
    `${FIXTURE}: a copied decision beside an unrelated production call has no subject`,
    `${FIXTURE}: a copy of production code checked against its oracle has no subject`,
    `${FIXTURE}: production code in a helper that nothing calls lends no subject`,
  ]);
});

test('a verbatim copy of a production function is found', () => {
  assert.deepEqual(copies(fixture), ['copied_prefix copies name_prefix']);
});
