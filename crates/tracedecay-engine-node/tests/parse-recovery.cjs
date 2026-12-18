const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');

const addonPath = process.env.TRACEDECAY_ENGINE_ADDON;
assert.ok(addonPath, 'Set TRACEDECAY_ENGINE_ADDON to the native addon built from this checkout');
const { CodeEngine } = require(require('node:path').resolve(addonPath));

const sha256 = source => 'sha256:' + createHash('sha256').update(source).digest('hex');

// Expected declaration and call offsets refer to the original UTF-8 bytes.
// Keep fixtures separate so a failed recovery identifies the grammar shape.
const SHAPES = Object.freeze({
  unicodeOverload: {
    path: 'src/utils/handler.ts',
    source: '// λ\r\ninterface Handler {\r\n  <A>(a: A): Promise<A>\r\n  <B>(b: B): Promise<B>\r\n}\r\nexport function run() { return invoke(); }\r\n',
    preservedSymbol: { name: 'run', line: 6, startByte: 88, endByte: 125 },
    call: { name: 'invoke', startByte: 112, endByte: 118 },
  },
  honoOverload: {
    path: 'src/utils/body.ts',
    source: [
      'interface ParseBody {',
      '  <A extends BodyData>(request: Request): Promise<A>',
      '  <B extends BodyData>(request: Request): Promise<B>',
      '}',
      'export function after() { return handle(); }',
      '',
    ].join('\n'),
    preservedSymbol: { name: 'after', line: 5, startByte: 137, endByte: 175 },
    call: { name: 'handle', startByte: 163, endByte: 169 },
  },
  jqInitializerInclude: {
    path: 'src/bytecode.c',
    source: [
      'static const struct entry entries[] = {',
      '#include "opcode_list.h"',
      '};',
      'int after(void) { return before(); }',
      '',
    ].join('\n'),
    preservedSymbols: [
      { name: 'entries', line: 1, startByte: 0, endByte: 68 },
      { name: 'after', line: 4, startByte: 68, endByte: 105 },
    ],
    call: { name: 'before', startByte: 93, endByte: 99 },
  },
  fmtNamespace: {
    path: 'src/os.cc',
    source: [
      'FMT_BEGIN_NAMESPACE',
      'void useful() { helper(); }',
      'FMT_END_NAMESPACE',
      '',
    ].join('\n'),
    preservedSymbol: { name: 'useful', line: 2, startByte: 20, endByte: 47 },
    call: { name: 'helper', startByte: 36, endByte: 42 },
  },
  fmtNamespaceApi: {
    path: 'src/os.cc',
    source: [
      'FMT_BEGIN_NAMESPACE',
      'FMT_API const std::error_category& category() noexcept { return cat(); }',
      'void run(int code) { check(code); }',
      'FMT_END_NAMESPACE',
      '',
    ].join('\n'),
    preservedSymbols: [
      { name: 'category', line: 2, startByte: 28, endByte: 93 },
      { name: 'run', line: 3, startByte: 93, endByte: 128 },
    ],
    calls: [
      { name: 'cat', startByte: 84, endByte: 87 },
      { name: 'check', startByte: 114, endByte: 119 },
    ],
  },
  fmtExceptionPair: {
    path: 'src/os.cc',
    source: [
      'void run(int code) {',
      '  FMT_TRY { work(code); }',
      '  FMT_CATCH(...) { report(); }',
      '  after();',
      '}',
      '',
    ].join('\n'),
    preservedSymbols: [{ name: 'run', line: 1, startByte: 0, endByte: 91 }],
    calls: [
      { name: 'work', startByte: 33, endByte: 37 },
      { name: 'report', startByte: 66, endByte: 72 },
      { name: 'after', startByte: 80, endByte: 85 },
    ],
  },
  fmtConditionalInclude: {
    path: 'test/format-test.cc',
    source: [
      '#if FMT_CPLUSPLUS > 201703L && FMT_HAS_INCLUDE(<version>)',
      '#  include <version>',
      '#endif',
      'int after(int value) { return ready(value); }',
      '',
    ].join('\n'),
    preservedSymbol: { name: 'after', line: 4, startByte: 86, endByte: 132 },
    call: { name: 'ready', startByte: 116, endByte: 121 },
  },
  fmtUsingTypename: {
    path: 'test/format-test.cc',
    source: [
      'template <typename Allocator>',
      'class Box : public Allocator {',
      ' public:',
      '  using typename Allocator::value_type;',
      '  value_type* allocate() { return alloc(); }',
      '};',
      'int after() { return ready(); }',
      '',
    ].join('\n'),
    preservedSymbols: [
      { name: 'Box', line: 1, startByte: 0, endByte: 158 },
      { name: 'allocate', kind: 'method', line: 5, startByte: 112, endByte: 154 },
      { name: 'after', line: 7, startByte: 158, endByte: 190 },
    ],
    calls: [
      { name: 'alloc', startByte: 144, endByte: 149 },
      { name: 'ready', startByte: 179, endByte: 184 },
    ],
  },
  fmtTestEnum: {
    path: 'test/format-test.cc',
    source: [
      'TEST(format_test, enum) { EXPECT_EQ(fmt::format("{}", foo), "0"); }',
      'int after() { return ready(); }',
      '',
    ].join('\n'),
    preservedSymbols: [
      { name: 'TEST', line: 1, startByte: 0, endByte: 68 },
      { name: 'after', line: 2, startByte: 68, endByte: 100 },
    ],
    calls: [
      { name: 'EXPECT_EQ', startByte: 26, endByte: 35 },
      { name: 'ready', startByte: 89, endByte: 94 },
    ],
  },
  fmtDeletedTemplate: {
    path: 'test/format-test.cc',
    source: [
      'namespace adl_test {',
      'template <typename... T> void make_format_args(const T&...) = delete;',
      '}',
      'int after() { return ready(); }',
      '',
    ].join('\n'),
    preservedSymbols: [
      { name: 'adl_test', line: 1, startByte: 0, endByte: 93 },
      { name: 'make_format_args', line: 2, startByte: 21, endByte: 90 },
      { name: 'after', line: 4, startByte: 93, endByte: 125 },
    ],
    call: { name: 'ready', startByte: 114, endByte: 119 },
  },
  fmtEnableIf: {
    path: 'test/format-test.cc',
    source: [
      'template <typename T, FMT_ENABLE_IF(!fmt::detail::is_integer<T>::value)>',
      'auto operator()(T) -> bool { return false; }',
      'int after() { return ready(); }',
      '',
    ].join('\n'),
    preservedSymbols: [
      { name: 'operator()', line: 1, startByte: 0, endByte: 118 },
      { name: 'after', line: 3, startByte: 118, endByte: 150 },
    ],
    call: { name: 'ready', startByte: 139, endByte: 144 },
  },
  fmtPragma: {
    path: 'test/format-test.cc',
    source: [
      '#if FMT_USE_BITINT',
      'FMT_PRAGMA_CLANG(diagnostic ignored "-Wbit-int-extension")',
      '#endif',
      'int after() { return ready(); }',
      '',
    ].join('\n'),
    preservedSymbol: { name: 'after', line: 4, startByte: 85, endByte: 117 },
    call: { name: 'ready', startByte: 106, endByte: 111 },
  },
});

// Adversarial lookalikes and unrelated malformations. None may be accepted as
// complete by either full indexing or retained reuse.
const NEGATIVES = Object.freeze({
  honoSameLine: {
    path: 'body.ts', source: 'interface P {\n  <A>(r: R): Promise<A> <B>(r: R): Promise<B>\n}\nexport function after() { return handle(); }\n',
  },
  honoNoReturnType: {
    path: 'body.ts', source: 'interface P {\n  <A>(r: R): Promise<A>\n  <B>(r: R)\n}\nexport function after() { return handle(); }\n',
  },
  honoUnrelatedSyntax: {
    path: 'body.ts', source: 'interface P {\n  <A>(r: R): Promise<A>\n  <B>(r: R): Promise<B>\n}\nconst broken = ;\nexport function after() { return handle(); }\n',
  },
  jqAngleInclude: {
    path: 'bytecode.c', source: 'static const struct entry entries[] = {\n#include <opcode_list.h>\n};\nint after(void) { return before(); }\n',
  },
  jqExtraToken: {
    path: 'bytecode.c', source: 'static const struct entry entries[] = {\n#include "opcode_list.h" extra\n};\nint after(void) { return before(); }\n',
  },
  jqUnrelatedBrokenCall: {
    path: 'bytecode.c', source: 'static const struct entry entries[] = {\n#include "opcode_list.h"\n};\nint broken( {\nint after(void) { return before(); }\n',
  },
  osMismatchedNamespace: {
    path: 'os.cc', source: 'FMT_BEGIN_NAMESPACE\nvoid useful() { helper(); }\nOTHER_END_NAMESPACE\n',
  },
  osMalformedBody: {
    path: 'os.cc', source: 'FMT_BEGIN_NAMESPACE\nint broken() { missing( ; }\nFMT_END_NAMESPACE\n',
  },
  osTypedCatch: {
    path: 'os.cc', source: 'void run() {\n  FMT_TRY { work(); }\n  FMT_CATCH(int) { report(); }\n}\n',
  },
  genericUnbalanced: {
    path: 'broken.cpp', source: 'int outer() {\n  if (ready) {\n    helper();\n',
  },
  genericBadExpression: {
    path: 'broken.ts', source: 'export function outer() {\n  const value = ;\n  return helper(value);\n}\n',
  },
  cppBrokenCondition: {
    path: 'broken.cc', source: '#if LIB_HAS_INCLUDE(\nint ok;\n#endif\n',
  },
  cppOrdinaryFunction: {
    path: 'broken.cc', source: 'ordinary(suite, enum) { run(); }\n',
  },
  cppUnrelatedMacro: {
    path: 'broken.cc', source: 'OTHER(diagnostic ignored "-Wx")\nint f() { return 1; }\n',
  },
  genericBadCall: {
    path: 'broken.c', source: 'int outer(void) {\n  broken( ;\n  return helper();\n}\n',
  },
});

const companion = { path: 'companion.ts', source: 'export const companion = 1;\n' };
const retainedCompanion = [{ path: companion.path, digest: sha256(companion.source) }];
const makeEngine = () => new CodeEngine('parse-recovery', 'fixture-worktree');
const byteRange = (source, start, end) => Buffer.from(source).subarray(start, end).toString();

// Expected evidence is located in the fixture itself.  The engine must preserve
// the original UTF-8 token and owner, not merely return a same-named row.
function byteIndex(source, token) {
  const text = Buffer.from(source);
  const needle = Buffer.from(token);
  for (let offset = text.indexOf(needle); offset !== -1; offset = text.indexOf(needle, offset + 1)) {
    const before = text[offset - 1];
    const after = text[offset + needle.length];
    const identifier = byte => byte !== undefined && /[A-Za-z0-9_]/.test(String.fromCharCode(byte));
    if (!identifier(before) && !identifier(after)) return offset;
  }
  assert.fail(`fixture contains identifier token ${token}`);
}

// Compare public evidence across cold and retained indexes without depending
// on opaque IDs or emission order. Keep distinct declarations with the same name.
function semanticFacts(facts) {
  const symbols = new Map(facts.symbols.map(row =>
    [row.id, [row.path, row.qualifiedName, row.startByte, row.endByte]]));
  const sorted = rows => rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    files: sorted([...facts.files]),
    symbols: sorted(facts.symbols.map(({ id, ...row }) => row)),
    unresolved: sorted(facts.unresolved.map(row => ({ ...row, source: symbols.get(row.source) }))),
    relations: sorted(facts.relations.map(row => ({
      ...row, source: symbols.get(row.source), target: symbols.get(row.target),
    }))),
    imports: sorted(facts.imports.map(row => ({ ...row, targetSymbol: symbols.get(row.targetSymbol) }))),
  };
}

function assertDigestAndCoverage(result, facts, file, partial) {
  assert.deepEqual(result.partialPaths, partial ? [file.path] : []);
  assert.equal(result.coverage.filesPartial, Number(partial));
  assert.equal(result.coverage.filesIndexed, 2);
  assert.equal(facts.files.find(row => row.path === file.path)?.digest, sha256(file.source));
  assert.equal(facts.files.find(row => row.path === companion.path)?.digest, sha256(companion.source));
  const companionSymbol = facts.symbols.find(row => row.path === companion.path && row.name === 'companion');
  assert.ok(companionSymbol, 'retained companion symbol survives reuse');
  assert.ok(byteRange(companion.source, companionSymbol.startByte, companionSymbol.endByte).includes('companion'));
}

function assertEvidence(facts, shape) {
  const symbols = shape.preservedSymbols ?? [shape.preservedSymbol];
  const declarations = facts.symbols.filter(row => row.path === shape.path);
  const actual = new Map();
  for (const expected of symbols) {
    const matches = declarations.filter(row => row.name === expected.name);
    assert.equal(matches.length, 1, expected.name);
    const [row] = matches;
    assert.deepEqual([row.startLine, row.startByte, row.endByte],
      [expected.line, expected.startByte, expected.endByte], expected.name);
    if (expected.kind) assert.equal(row.kind, expected.kind);
    assert.ok(byteRange(shape.source, row.startByte, row.endByte).includes(expected.name));
    actual.set(expected.name, row.id);
  }

  // Declaration ranges here are fixed in the fixtures. Calls belong to the
  // innermost enclosing declaration, including methods inside class templates.
  const parent = span => symbols.filter(s =>
    s !== span && s.startByte <= span.startByte && s.endByte >= span.endByte)
    .sort((a, b) => (a.endByte - a.startByte) - (b.endByte - b.startByte))[0];
  const calls = shape.calls ?? [shape.call];
  const refs = facts.unresolved.filter(row => row.kind === 'calls');
  assert.equal(refs.length, calls.length);
  for (const expected of calls) {
    const matches = refs.filter(row => row.name === expected.name && row.startByte === expected.startByte);
    assert.equal(matches.length, 1, expected.name);
    const [row] = matches;
    assert.equal(row.endByte, expected.endByte);
    assert.equal(byteRange(shape.source, row.startByte, row.endByte), expected.name);
    assert.equal(row.source, actual.get(parent(expected).name), expected.name);
  }
  for (const child of symbols) {
    const owner = parent(child);
    if (!owner) continue;
    const edges = facts.relations.filter(row => row.kind === 'contains' && row.target === actual.get(child.name));
    assert.deepEqual(edges.map(edge => edge.source), [actual.get(owner.name)], child.name);
    assert.ok(byteRange(shape.source, edges[0].startByte, edges[0].endByte).includes(child.name));
  }
}

async function coldIndex(file) {
  const engine = makeEngine();
  try {
    const result = await engine.index([file, companion]);
    const facts = await engine.facts(true);
    return { result, facts };
  } finally {
    engine.close();
  }
}

async function retainedIndex(engine, file) {
  const result = await engine.indexRetained([file], retainedCompanion);
  const facts = await engine.facts(true);
  return { result, facts };
}

for (const [key, shape] of Object.entries(SHAPES)) {
  test('grammar recovery preserves source evidence across edits for ' + key, async t => {
    const file = { path: shape.path, source: shape.source };
    const engine = makeEngine();
    t.after(() => engine.close());
    const result = await engine.index([file, companion]);
    const facts = await engine.facts(true);
    assertDigestAndCoverage(result, facts, file, false);
    assertEvidence(facts, shape);

    const broken = {
      ...file, source: file.source + (file.path.endsWith('.ts') ? 'const invalid = ;\n' : 'int invalid( {\n'),
    };
    // A same-length rename changes the call target while retaining its original span.
    const [first, ...rest] = shape.calls ?? [shape.call];
    const name = (first.name.startsWith('a') ? 'b' : 'a') + first.name.slice(1);
    const bytes = Buffer.from(file.source);
    bytes.write(name, first.startByte);
    const edited = { ...file, source: bytes.toString() };
    for (const next of [broken, file, edited]) {
      const retained = await retainedIndex(engine, next);
      const cold = await coldIndex(next);
      assertDigestAndCoverage(retained.result, retained.facts, next, next === broken);
      assertDigestAndCoverage(cold.result, cold.facts, next, next === broken);
      assert.deepEqual(semanticFacts(retained.facts), semanticFacts(cold.facts));
      if (next === file) assertEvidence(retained.facts, shape);
      if (next === edited) assertEvidence(retained.facts,
        { ...shape, ...edited, calls: [{ ...first, name }, ...rest] });
    }
  });
}

for (const [key, file] of Object.entries(NEGATIVES)) {
  test(`unsupported or malformed syntax stays partial for ${key}`, async t => {
    const fresh = await coldIndex(file);
    assertDigestAndCoverage(fresh.result, fresh.facts, file, true);

    const engine = makeEngine();
    t.after(() => engine.close());
    await engine.index([companion]);
    const retained = await retainedIndex(engine, file);
    assertDigestAndCoverage(retained.result, retained.facts, file, true);
    assert.deepEqual(semanticFacts(retained.facts), semanticFacts(fresh.facts));
  });
}

test('ordinary grammar equivalents keep the expected declarations and calls', async () => {
  const cleanSources = {
    honoOverload: SHAPES.honoOverload.source.replace('\n  <B extends', ';\n  <B extends'),
    jqInitializerInclude: SHAPES.jqInitializerInclude.source.replace('#include "opcode_list.h"', '"opcode_list.h"'),
    fmtNamespace: SHAPES.fmtNamespace.source.replace('FMT_BEGIN_NAMESPACE', 'namespace fmt {').replace('FMT_END_NAMESPACE', '}'),
    fmtNamespaceApi: SHAPES.fmtNamespaceApi.source
      .replace('FMT_BEGIN_NAMESPACE', 'namespace fmt {')
      .replace('FMT_END_NAMESPACE', '}')
      .replace('FMT_API ', ''),
    fmtExceptionPair: SHAPES.fmtExceptionPair.source.replace('FMT_TRY', 'try').replace('FMT_CATCH', 'catch'),
    fmtConditionalInclude: '#if defined(FMT_CPLUSPLUS)\n#  include <version>\n#endif\nint after(int value) { return ready(value); }\n',
    fmtUsingTypename: SHAPES.fmtUsingTypename.source.replace('using typename Allocator::value_type;', 'using value_type = typename Allocator::value_type;'),
    fmtTestEnum: SHAPES.fmtTestEnum.source.replace('TEST(format_test, enum)', 'TEST(format_test, integer)'),
    fmtDeletedTemplate: SHAPES.fmtDeletedTemplate.source.replace(' = delete;', ';'),
    fmtEnableIf: 'template <typename T, bool Enabled = !fmt::detail::is_integer<T>::value>\nauto operator()(T) -> bool { return false; }\nint after() { return ready(); }\n',
    fmtPragma: SHAPES.fmtPragma.source.replace('FMT_PRAGMA_CLANG(diagnostic ignored "-Wbit-int-extension")', '#pragma clang diagnostic ignored "-Wbit-int-extension"'),
  };

  for (const [key, source] of Object.entries(cleanSources)) {
    const shape = { ...SHAPES[key], key };
    const file = { path: shape.path, source };
    const fresh = await coldIndex(file);
    assertDigestAndCoverage(fresh.result, fresh.facts, file, false);
    for (const expected of shape.preservedSymbols ?? [shape.preservedSymbol]) {
      const symbol = fresh.facts.symbols.find(row => row.path === file.path && row.name === expected.name);
      assert.ok(symbol, `${key}: ${expected.name}`);
      assert.equal(symbol.startLine, expected.line);
      assert.equal(byteRange(source, symbol.startByte, symbol.endByte).includes(expected.name), true);
    }
    for (const expected of shape.calls ?? [shape.call]) {
      const startByte = byteIndex(source, expected.name);
      const call = fresh.facts.unresolved.find(row =>
        row.name === expected.name && row.startByte === startByte
        && row.endByte === startByte + Buffer.byteLength(expected.name));
      assert.ok(call, `${key}: ${expected.name}`);
      assert.equal(byteRange(source, call.startByte, call.endByte), expected.name);
    }
  }
});
