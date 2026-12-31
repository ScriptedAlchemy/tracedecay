// How TypeScript and JavaScript imports resolve through packages, compiler
// options, barrels and builds (fixtures/typescript-monorepo).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture, importStatement, publish, tally } = require('./support/graph.cjs');

/** How often each caller reaches `target` through an import. */
const importers = (graph, target) => tally(graph.callers(target, 'name_resolved'));

const openNames = graph => graph.unbound().map(row => row.name).sort();

test('a child paths option replaces inherited aliases, even when empty', async t => {
  const children = { inherit: undefined, replace: { app: ['./main'] }, clear: {}, missing: { ui: ['./absent'] } };
  const graph = await publish(t, {
    'shared/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { ui: ['./ui'] } } }),
    'shared/ui.ts': 'export function draw() {}',
    ...Object.fromEntries(Object.entries(children).flatMap(([dir, paths]) => [
      [dir + '/tsconfig.json', JSON.stringify({
        extends: '../shared/tsconfig.json',
        compilerOptions: { paths },
      })],
      [dir + '/main.ts', "import { draw } from 'ui'; function main() { draw() }"],
    ])),
  });
  assert.deepEqual(importers(graph, 'shared/ui.ts::draw'), { 'inherit/main.ts::main': 1 });
});

test('every import form of a workspace binds every call site', async t => {
  const graph = await publish(t, fixture('typescript-monorepo'));
  const main = 'apps/web/src/main.ts::main';
  const joins = 'apps/web/test/report.helpers.test.ts::report helpers::joins rows';
  const [defaults, namespaces] = ['consumeDefaults', 'consumeNamespaces'].map(name => 'apps/web/src/consumers.ts::' + name);
  const hops = 'apps/web/src/hop-consumer.ts::consumeHops';
  const shadowing = 'apps/web/test/shadowing.test.ts';
  for (const [target, expected] of Object.entries({
    // `@fixture/shared` by manifest name, through `exports["."]` mapped from
    // `dist/` to `src/` and then the barrel. An explicit import binds even a
    // name as common as `format`.
    'packages/shared/src/format.ts::format': { [main]: 2 },
    // `export { sum as add } from` and the `./math` subpath.
    'packages/shared/src/math.ts::sum': { [main]: 2 },
    // `./report.helpers` and `../src/report.helpers` name one dotted file.
    'apps/web/src/report.helpers.ts::buildReport': { [main]: 1, [joins]: 2 },
    // `./lib` is `lib/index.ts`, which forwards from `./x`.
    'apps/web/src/lib/x.ts::reexported': { [main]: 1 },
    // `paths` of the nearest tsconfig, whose base comes from `extends`.
    'apps/web/src/widgets/widget.ts::widget': { [main]: 1 },
    // Default imports: a function, one that `relay.ts` exports again, a name,
    // `export { impl as default }` and `export { default as welcome } from`.
    'apps/web/src/defaults/greet.ts::greet': { [defaults]: 2 },
    'apps/web/src/defaults/farewell.ts::farewell': { [defaults]: 1 },
    'apps/web/src/defaults/aliased.ts::aliasedImpl': { [defaults]: 1 },
    'apps/web/src/defaults/welcome.ts::welcome': { [defaults]: 2 },
    // `import * as`, a nested `export * as` behind a package, and a named
    // import of that namespace.
    'apps/web/src/tools.ts::sharpen': { [namespaces]: 1 },
    'packages/shared/src/strings.ts::upper': { [namespaces]: 1 },
    'packages/shared/src/strings.ts::lower': { [namespaces]: 1 },
    // Export clauses that forward a binding of their own module.
    'apps/web/src/hops.ts::hopped': { [hops]: 1, [shadowing + '::hopped::calls the import']: 1 },
    'apps/web/src/hops.ts::inner': { [hops]: 1 },
    'apps/web/src/hop-target.ts::relayTarget': { [hops]: 1, [shadowing + '::calls the imported relay']: 1 },
    // The local `renamed` is not what `export { inner as renamed }` exports.
    'apps/web/src/hops.ts::renamed': {},
    // `export * from` never forwards `default`.
    'packages/shared/src/defaulted.ts::defaulted': {},
    // Imports that lead nowhere never fall back to a name.
    'apps/web/src/decoys.ts::missing': {},
    'apps/web/src/decoys.ts::gone': {},
    'apps/web/src/decoys.ts::useState': {},
    'apps/web/src/decoys.ts::absentMember': {},
  })) assert.deepEqual(importers(graph, target), expected, target);
});

test('a test title is no call target and a helper hides an import only in its scope', async t => {
  const graph = await publish(t, fixture('typescript-monorepo'));
  const path = 'apps/web/test/shadowing.test.ts';
  for (const title of ['hopped', 'relayed']) assert.deepEqual(graph.callers(`${path}::${title}`), [], title);
  const shadowed = path + '::relayed::calls the local helper';
  assert.deepEqual(graph.callers(path + '::relayed::relayed', 'syntax_exact'), [shadowed]);
  assert.ok(!graph.callers('apps/web/src/hop-target.ts::relayTarget').includes(shadowed));
});

test('the dependents of a file are every importer, and open imports make them partial', async t => {
  const graph = await publish(t, fixture('typescript-monorepo'));
  const [main, consumers] = ['apps/web/src/main.ts', 'apps/web/src/consumers.ts'];
  // `gaps.ts` imports from a module that is not indexed and from a subpath
  // that the package does not export, so an empty list is incomplete.
  for (const [path, expected, partial] of [
    ['packages/shared/src/format.ts', [main], false],
    ['apps/web/src/report.helpers.ts', [main, 'apps/web/test/report.helpers.test.ts'], false],
    ['apps/web/src/lib/x.ts', [main], false],
    ['apps/web/src/decoys.ts', [], true],
    ['apps/web/src/defaults/welcome.ts', [consumers], false],
    ['apps/web/src/tools.ts', [consumers], false],
    ['packages/shared/src/strings.ts', [consumers], false],
    ['packages/shared/src/defaulted.ts', [], true],
  ]) assert.deepEqual(graph.dependents(path), [expected, partial], path);
  for (const name of ['missing', 'gone', 'absentMember']) assert.ok(graph.partial('apps/web/src/decoys.ts::' + name), name);
  const open = openNames(graph);
  for (const name of ['defaulted', 'gone', 'missing', 'relayedMissing', 'tools.absentMember']) {
    assert.ok(open.includes(name), `${name} in ${open}`);
  }
});

test('cyclic barrels tell one export on two paths from a conflict and a shadow', async t => {
  const graph = await publish(t, {
    'leaf.ts': `export function shared() {}
export function chosen() {}
export function local() {}
`,
    'left.ts': `export * from './barrel';
export * from './leaf';
export function clash() {}
`,
    'right.ts': `export * from './leaf';
export function clash() {}
`,
    'barrel.ts': `export * from './left';
export * from './right';
export function local() {}
function chosen() {}
export { shared as chosen } from './leaf';
`,
    'consumer.ts': `import { shared, clash, chosen, local, absent } from './barrel';
export function run() { shared(); clash(); chosen(); local(); absent(); }
`,
  });
  const shared = graph.symbol('leaf.ts::shared');
  const local = graph.symbol('barrel.ts::local');
  const imports = graph.facts.imports.filter(row => row.path === 'consumer.ts');
  assert.ok(imports.every(row => row.targetPath === 'barrel.ts'));
  assert.deepEqual(Object.fromEntries(imports.map(row => [row.importedName, row.targetSymbol])),
    { shared: shared.id, clash: undefined, chosen: shared.id, local: local.id, absent: undefined });
  assert.deepEqual(importers(graph, shared), { 'consumer.ts::run': 2 });
  assert.deepEqual(importers(graph, local), { 'consumer.ts::run': 1 });
  for (const decoy of ['left.ts::clash', 'right.ts::clash', 'barrel.ts::chosen', 'leaf.ts::chosen', 'leaf.ts::local']) {
    assert.deepEqual(importers(graph, decoy), {}, decoy);
  }
  assert.deepEqual(openNames(graph), ['absent', 'clash']);
});

test('outDir takes the longest match and then the first declaration', async t => {
  const view = 'export function renderView() {}\n';
  const config = (rootDir, outDir) => JSON.stringify({ compilerOptions: { rootDir, outDir } });
  const graph = await publish(t, {
    'tsconfig.base.json': config('src', 'dist'),
    'tsconfig.browser.json': config('web', 'dist/browser'),
    'tsconfig.legacy.json': config('legacy', 'dist/browser'),
    'src/browser/view.ts': view,
    'web/view.ts': view,
    'legacy/view.ts': view,
    'app.ts': "import { renderView } from './dist/browser/view';\nexport function main() { renderView(); }\n",
  });
  assert.deepEqual(importers(graph, 'web/view.ts::renderView'), { 'app.ts::main': 1 });
  for (const dir of ['src/browser', 'legacy']) assert.deepEqual(importers(graph, dir + '/view.ts::renderView'), {}, dir);
});

// webpack-external-import compiles with `babel src -d .`. A factory that
// requires the published path binds while only the sources are indexed.
test('a require of the published root binds the class in src', async t => {
  const graph = await publish(t, {
    'package.json': `{
  "name": "webpack-external-import",
  "files": ["webpack", "index.js"],
  "scripts": { "compile": "babel src -d ." }
}
`,
    'src/webpack/index.js': `class URLImportPlugin {
  constructor(opts) { this.opts = opts; }
}
module.exports = URLImportPlugin;
`,
    'manual/webpack/webpackConfigFactory.js': `const URLImportPlugin = require("../../webpack");
module.exports = (siteId) => {
return new URLImportPlugin({ manifestName: \`website-\${siteId}\` });
};
`,
  });
  const callers = Object.keys(importers(graph, 'src/webpack/index.js::URLImportPlugin'));
  assert.ok(callers.some(name => name.includes('webpackConfigFactory.js')), String(callers));
});

const FOO = 'export function foo() { return 1; }\n';

test('a missing relative module without a declared build stays open', async t => {
  const graph = await publish(t, {
    'package.json': '{\n  "name": "app",\n  "main": "index.js"\n}\n',
    'src/foo.ts': FOO,
    'app.ts': "import { foo } from './foo';\nfoo();\n",
  });
  assert.deepEqual(openNames(graph), ['foo']);
  assert.deepEqual(graph.edges().filter(row => row.to.qualifiedName === 'src/foo.ts::foo'), []);
});

test('only a declared build maps dist to its source', async t => {
  for (const [path, manifest, maps] of [
    ['tsconfig.json', '{ "compilerOptions": { "rootDir": "src", "outDir": "dist" } }', true],
    // This config only checks types.
    ['tsconfig.json', '{ "compilerOptions": { "rootDir": "src", "outDir": "dist", "noEmit": true } }', false],
    // A package runner still runs the compiler, and `echo` only names it.
    ['package.json', '{ "name": "app", "scripts": { "compile": "npx babel src -d dist" } }', true],
    ['package.json', '{ "name": "app", "files": ["dist"], "scripts": { "hint": "echo babel src -d dist" } }', false],
    ['package.json', '{ "name": "app", "files": ["dist"] }', false],
  ]) {
    const graph = await publish(t, { [path]: manifest, 'src/foo.ts': FOO, 'app.ts': "import { foo } from './dist/foo';\nfoo();\n" });
    const callers = Object.keys(importers(graph, 'src/foo.ts::foo'));
    assert.equal(callers.length > 0, maps, manifest);
    assert.ok(callers.every(name => name.includes('app.ts')), manifest);
  }
});

test('comments inside compilerOptions keep the path aliases', async t => {
  // A `//` inside a string is no comment.
  const graph = await publish(t, {
    'tsconfig.json': `{
  "compilerOptions": {
    // The alias below /* is not closed here
    "baseUrl": ".",
    /* "paths": { "@lib/*": ["./missing/*"] }, */
    "sourceRoot": "https://example.test/src",
    "paths": {
      "@lib/*": ["./src/lib/*"] // trailing
    }
  }
}
`,
    'src/lib/tool.ts': 'export function tool() {}\n',
    'src/main.ts': `import { tool } from '@lib/tool';
export function run() { tool(); }
`,
  });
  assert.deepEqual(importers(graph, 'src/lib/tool.ts::tool'), { 'src/main.ts::run': 1 });
});

test('a build does not claim a missing file of another package', async t => {
  // One package is inside the output directory, the other beside the build.
  const nested = await publish(t, {
    'package.json': '{\n  "name": "app",\n  "scripts": { "compile": "babel src -d ." }\n}\n',
    'packages/widget/package.json': '{\n  "name": "@app/widget"\n}\n',
    'src/packages/widget/foo.ts': FOO,
    'packages/widget/user.ts': "import { foo } from './foo';\nfoo();\n",
  });
  assert.deepEqual(openNames(nested), ['foo']);
  assert.deepEqual(importers(nested, 'src/packages/widget/foo.ts::foo'), {});
  const sibling = await publish(t, {
    'packages/widget/package.json': '{\n  "name": "@app/widget",\n  "scripts": { "compile": "babel src -d .." }\n}\n',
    'packages/other/package.json': '{\n  "name": "@app/other"\n}\n',
    'packages/widget/src/other/foo.ts': FOO,
    'packages/other/user.ts': "import { foo } from './foo';\nfoo();\n",
  });
  assert.deepEqual(importers(sibling, 'packages/widget/src/other/foo.ts::foo'), {});
});

test('a named CommonJS export binds the constructor behind a require', async t => {
  const graph = await publish(t, {
    'src/plugin.js': `class Internal {}
exports.Plugin = Internal;
`,
    'src/factory.js': `const { Plugin } = require('./plugin');
module.exports = () => new Plugin();
`,
  });
  const callers = Object.keys(importers(graph, 'src/plugin.js::Internal'));
  assert.ok(callers.some(name => name.includes('factory.js')), String(callers));
});

test('a class that is imported as a type is used by the methods that name it', async t => {
  const graph = await publish(t, {
    'src/Compiler.ts': `export class Compiler {
  run() {}
}
`,
    'src/JsonpTemplatePlugin.ts': `import type { Compiler } from './Compiler';
export default class JsonpTemplatePlugin {
apply(compiler: Compiler) {
compiler.run();
}
}
`,
  });
  const uses = graph.edges('uses').filter(row => row.to.qualifiedName === 'src/Compiler.ts::Compiler').map(row => row.from.qualifiedName);
  assert.ok(uses.some(name => name.includes('JsonpTemplatePlugin') || name.includes('apply')), String(uses));
});

test('a call binds a module constant and does not pass a local that hides it', async t => {
  const graph = await publish(t, {
    'src/a.ts': `const make = (f: any) => f;
export function plain() {}
export const built = make(plain);
export function same() { built(); }
`,
    'src/b.test.ts': `import { built, plain } from './a';
export function uses() { built(); }
test('hides', () => wrap(() => { const plain = () => 1; plain(); }));
`,
  });
  assert.deepEqual(graph.callers('src/a.ts::built'), ['src/a.ts::same', 'src/b.test.ts::uses']);
  assert.deepEqual(graph.callers('src/a.ts::plain'), []);
});

test('an import is a row of its file and never a symbol', async t => {
  const source = 'import type { Foo, Bar as Baz } from "../models";\nexport function local() { return Foo; }\n';
  const graph = await publish(t, { 'src/a.ts': source, 'src/b.ts': 'import { run as execute } from "runner";\nexecute();\n' });
  const rows = graph.facts.imports.filter(row => row.path === 'src/a.ts');
  assert.deepEqual(rows.map(row => [row.specifier, row.importedName, row.startByte]), [['../models', 'Foo', 14], ['../models', 'Bar', 19]]);
  for (const row of rows) assert.equal(importStatement(source, row), source.split('\n')[0]);
  // The bare call belongs to its module.
  assert.deepEqual(graph.facts.symbols.map(row => row.name).sort(), ['<module>', 'local']);
});
