const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, read } = require('../support.cjs');

const imports = file => file.imports.map(row =>
  [row.module, row.imported, row.local, row.space, Boolean(row.public), Boolean(row.glob)]);

test('type_only_wildcard_exports_bind_no_value', async () => {
  // The grammar has no `export type *`, so these parses are partial and only their rows are checked.
  for (const [source, ...expected] of [
    ["export type * from 'pkg';", ['pkg', '*', null, 'type', true, true]],
    ["export type * as Lib from 'pkg';", ['pkg', '*', 'Lib', 'type', true, false]],
    ["export/*a*/type/*b*/*\nfrom 'pkg';", ['pkg', '*', null, 'type', true, true]],
  ]) {
    assert.deepEqual(imports(await read('x.ts', source)), expected, source);
  }
});

test('quoted_and_default_namespace_exports_keep_their_names', async () => {
  for (const path of ['x.ts', 'x.js']) {
    for (const [name, local] of [["'my-lib'", 'my-lib'], ['default', 'default'], ['lib', 'lib']]) {
      const source = `export * as ${name} from 'pkg';`;
      const file = await extract(path, source);
      assert.deepEqual(imports(file), [['pkg', '*', local, 'value', true, false]], `${path} ${source}`);
    }
  }
});

test('qualified_class_bases_are_extends_relations', async () => {
  for (const [base, ...expected] of [
    ['pkg.Base', 'pkg::Base'],
    ['pkg.deep.Base<T>', 'pkg::deep::Base'],
    ['Base<T>', 'Base'],
    // These are values that no dotted name states.
    ['mixin(Base)'],
    ['pkg?.Base'],
    ['this.Base'],
  ]) {
    const file = await extract('a.ts', `class C extends ${base} {}`);
    assert.deepEqual(file.refs('extends'), expected, base);
  }
});

test('arrow_signatures_end_at_their_own_arrow', async () => {
  for (const [head, body] of [
    ['f = (x: () => void) =>', ' 1'],
    ['f = (x: () => void): (() => number) =>', ' x'],
    ['f = <T extends () => void>(x: T) =>', ' { x(); }'],
    ['f = x =>', ' x'],
  ]) {
    const file = await extract('a.ts', `const ${head}${body};`);
    assert.equal(file.node('f').signature, head);
  }
});
