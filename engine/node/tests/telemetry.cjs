const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { addon } = require('./support/graph.cjs');

// One process runs every kind of job, because the setting is read once. Each
// job writes its name to the log before it starts.
const jobs = `
  const { writeSync } = require('node:fs');
  const { CodeEngine } = require(process.env.TRACEDECAY_ENGINE_ADDON);
  const files = [
    { path: 'LICENSE', source: 'text\\n' },
    { path: 'src/lib.rs', source: 'pub fn a() { b() }\\nfn b() {}\\n' },
    { path: 'web/c.svelte', source: '<script>\\nexport function k() { return b(); }\\n</script>\\n' },
    { path: 'web/main.ts', source: 'import { b } from "./b";\\nexport function m() { return b(); }\\n' },
  ];
  const query = ['callers', 2, files, '/', [], 'src/lib.rs', 'b'];
  (async () => {
    const engine = new CodeEngine('fixture.telemetry', 'checkout');
    for (const [name, run] of Object.entries({
      index: () => engine.index(files),
      reindex: () => engine.index(files),
      outline: () => engine.outline(files),
      declarationNames: () => engine.declarationNames(files),
      syntax: () => engine.syntax('src/lib.rs'),
      facts: () => engine.facts(true),
      impact: () => engine.impact('src/lib.rs', 'b'),
      account: () => engine.account(...query),
    })) {
      writeSync(2, 'JOB ' + name + '\\n');
      await run();
    }
    engine.close();
  })();
`;

function logged(setting) {
  const env = { ...process.env, TRACEDECAY_ENGINE_ADDON: addon };
  delete env.TRACEDECAY_SPAN_TIMINGS;
  if (setting !== undefined) env.TRACEDECAY_SPAN_TIMINGS = setting;
  const child = spawnSync(process.execPath, ['-e', jobs], { env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  return child.stderr.split('\n').filter(Boolean);
}

const duration = String.raw`\d+(?:\.\d+)?(?:ns|µs|ms|s)`;
const close = new RegExp(`^TRACE ([\\w.]+): close time\\.busy=${duration} closed=(\\d+) busy\\.total=${duration} ` +
  `busy\\.max=${duration}( sampled=1/32)?$`);

// Three files have a parser. The TypeScript one is parsed once more for its
// import statement, and the Svelte one is masked before its grammar is found.
const read = {
  'code_extraction.language': 5,
  'code_extraction.parse_file': 4,
  'code_extraction.query': 3,
  'code_extraction.traverse_file': 3,
  'code_index.extract.fit': 3,
  'code_index.extract.parser_artifact': 3,
  'code_index.file.index': 3,
};
const build = {
  'code_index.build': 1,
  'code_index.build.materialize': 1,
  'code_index.build.plan_generation': 1,
  'code_index.intake.admission': 1,
  'runtime_core.resident.reserve': 1,
};
// Every file is shared. Only the import statements are read again.
const rebuild = {
  ...build,
  'code_extraction.language': 1,
  'code_extraction.parse_file': 1,
  'code_index.workers.install': 1,
  'TRACE code_index_generation_state: value="resume"': 1,
};

test('TRACEDECAY_SPAN_TIMINGS=1 logs each step of each job under one set of totals', () => {
  const seen = {};
  const totals = new Map();
  let job;
  for (const line of logged('1')) {
    if (line.startsWith('JOB ')) {
      job = seen[line.slice(4)] = {};
      continue;
    }
    const span = close.exec(line);
    const name = span ? span[1] : line;
    job[name] = (job[name] ?? 0) + 1;
    if (!span) continue;
    if (!totals.has(name)) totals.set(name, []);
    totals.get(name).push(Number(span[2]));
    assert.equal(!!span[3], name === 'code_index.materialize.file', name);
  }
  assert.deepEqual(seen, {
    index: {
      ...read,
      ...build,
      'code_index.test_roots': 1,
      // One span for the job and one for each window of files.
      'code_index.workers.install': 4,
      // The first of 32 passes.
      'code_index.materialize.file': 1,
      'TRACE code_index_generation_state: value="initial"': 1,
    },
    reindex: { ...rebuild, 'code_index.test_roots': 1 },
    // It resolves nothing, so no test can reach a declaration.
    outline: rebuild,
    declarationNames: {
      'code_extraction.language': 4,
      'code_extraction.parse_file': 3,
      'code_extraction.query': 3,
      'code_extraction.traverse_file': 2,
      'code_index.workers.install': 1,
    },
    syntax: {},
    facts: {},
    impact: {},
    account: { 'code_extraction.language': 2, 'code_extraction.parse_file': 2 },
  });
  // A second set of totals would count some closes from 1 again.
  for (const [name, counts] of totals) {
    assert.deepEqual(counts.sort((a, b) => a - b), counts.map((_, i) => i + 1), name);
  }
});

test('any other setting logs nothing', () => {
  for (const setting of [undefined, '', '0', '11', 'true']) {
    assert.deepEqual(logged(setting).filter(line => !line.startsWith('JOB ')), []);
  }
});
