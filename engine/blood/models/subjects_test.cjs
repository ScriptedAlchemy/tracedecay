// Every model test must exercise the engine code it models. A model file names
// that code in a `// Subjects:` line after its namespace. When it names more
// than one function, each test names its own subjects in a `// Subjects:` line
// among the comments directly above it. The Blood compiler's call graph shows
// what each test reaches through test code alone: its own body, test helpers,
// and the model types and impls it explores. A test passes only when that
// reach includes every subject it names, so neither a copied decision beside
// an unrelated production call nor one beside another subject of its file
// passes.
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

const SUBJECTS = /^\/\/ Subjects: (.+)$/;
const names = list => list.split(',').map(name => name.trim()).filter(Boolean);

// Each model file's subjects, and those of each of its tests, by test name.
const families = new Map();
const declared = new Map();
for (const source of input('TRACEDECAY_MODEL_SOURCES').split(/^@@@ /m).filter(Boolean)) {
  const [path, ...rows] = source.split('\n');
  const file = basename(path.trim());
  assert.equal(rows[0], 'namespace engine', `${file} does not start with its namespace`);
  const family = rows[2]?.match(SUBJECTS);
  if (family) families.set(file, names(family[1]));
  rows.forEach((row, at) => {
    const opened = row.match(/^test "(.*?)" \{/);
    if (!opened) return;
    for (let above = at - 1; above > 2 && rows[above].startsWith('//'); above--) {
      const own = rows[above].match(SUBJECTS);
      if (own) declared.set(`engine.${opened[1]}`, names(own[1]));
    }
  });
}

/** What a test names as its subjects: its own line, or its file's only one. */
function subjectsOf(entry) {
  const own = declared.get(entry.name);
  if (own) return own;
  const family = families.get(basename(entry.file)) ?? [];
  return family.length === 1 ? family : [];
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

/** The tests of `files` that name no subject or miss one they name. */
function withoutSubject(files) {
  const refused = [];
  for (const entry of tests) {
    const file = basename(entry.file);
    if (entry.kind !== 'test' || !files(file)) continue;
    const reached = reach(entry.name);
    const named = subjectsOf(entry);
    const missed = named.filter(name => !reached.has(name));
    if (named.length === 0) refused.push(`${file}: ${short(entry.name)} names no subject`);
    else if (missed.length > 0) {
      refused.push(`${file}: ${short(entry.name)} misses ${missed.join(', ')} and reaches ${[...reached].sort().join(', ') || 'nothing'}`);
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

// The compiler supplies each definition separately, including the contract.
// An inline postcondition needs a proof or an explicit account of why
// Bloath cannot check it. Removing the contract must remove its entry too.
test('every production postcondition is accounted for and proofs have production callers', () => {
  const contracts = process.env.BLOATH_CONTRACTS.split(' ');
  const safety = process.env.BLOATH_SAFETY.split(' ');
  const unproved = [
    // More than 64 input bits for the scalar contract checker.
    'add_charge', 'complete', 'mark', 'next_capacity', 'width',
    // Tagged results, mutable records, effects or function arguments.
    'decide_impact', 'detach_closed', 'intern_exact', 'refuse_parse', 'word_evidence',
    // Arithmetic guards are inferred, but the quotient postcondition remains open.
    'word_count',
  ];
  const declared = definitions
    .filter(d => production.has(d.name) && /^\s*ensures\s*\{/m.test(d.text))
    .map(d => short(d.name));
  assert.deepEqual(declared.sort(), [...contracts, ...unproved].sort());
  for (const name of [...contracts, ...safety]) {
    const target = `engine.${name}`;
    assert.ok(production.has(target), `${name} is absent from the engine`);
    assert.ok(callers.some(row => row.target === target && row.callers.some(c => production.has(c.name))),
      `${name} has no production caller`);
  }
});

test('every model file names production subjects that its tests name', () => {
  const files = new Set(tests.map(entry => basename(entry.file)));
  assert.ok(files.size > 1, 'the compiler listed no model test');
  for (const file of files) {
    const family = families.get(file);
    assert.ok(family?.length, `${file} has no "// Subjects:" line after its namespace`);
    const named = new Set();
    for (const entry of tests) {
      if (basename(entry.file) !== file) continue;
      for (const name of subjectsOf(entry)) {
        assert.ok(family.includes(name), `${file}: ${short(entry.name)} names ${name}, which its file does not`);
        named.add(name);
      }
    }
    for (const name of family) {
      assert.ok(production.has(`engine.${name}`), `${file}: subject ${name} is not a production function`);
      assert.ok(named.has(name), `${file}: no test names its subject ${name}`);
    }
  }
});

test('every model test reaches each subject it names', () => {
  assert.deepEqual(withoutSubject(shipped), []);
});

test('no model copies a production function', () => {
  assert.deepEqual(copies(shipped), []);
});

test('a copy beside nothing, an unrelated call or another subject has no subject', () => {
  assert.deepEqual(withoutSubject(fixture).sort(), [
    `${FIXTURE}: a copied decision beside an unrelated production call has no subject misses name_prefix and reaches fact_text`,
    `${FIXTURE}: a copied decision beside another subject of its file has no subject misses name_prefix and reaches budget_references, nothing_picked`,
    `${FIXTURE}: a copy of production code checked against its oracle has no subject misses name_prefix and reaches nothing`,
    `${FIXTURE}: a test of a file with several subjects must name its own names no subject`,
    `${FIXTURE}: production code in a helper that nothing calls lends no subject misses name_prefix and reaches nothing`,
  ]);
});

test('a verbatim copy of a production function is found', () => {
  assert.deepEqual(copies(fixture), ['copied_prefix copies name_prefix']);
});
