// Which exports a review of the whole project may report. Every row is a checkout. In `shop` files, `hit` is used in a
// way that is easy to miss and must never be reported. Its twin is the same checkout without that use, or with one that
// spells what it takes. There `hit` is really dead, so a rule that keeps everything fails.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from '@rstest/core';
import { createWorker } from '../../engine.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';
import { frame } from './replies.ts';

type Files = Record<string, string>;
type Row = readonly [name: string, files: Files, rows: readonly string[]];

const text = 'export function hit() {}\nexport function anchor() {}\n';
const anchor = "import { anchor } from './shop';\nanchor();\n";
const python = 'def hit(): pass\ndef anchor(): pass\n';

/** `shop.ts` with one plain import, and one more file. */
const script = (name: string, use: string, more: Files = {}): Row => [name, { 'shop.ts': text, 'anchor.ts': anchor, 'use.ts': use, ...more }, []];
const dead = ([name, files]: Row, more: Files = {}, rows = ['shop.ts hit']): Row => [`dead twin: ${name}`, { ...files, ...more }, rows];
/** `src/shop.ts` in a package with this manifest. */
const offered = (name: string, manifest: object | string, rows: readonly string[] = []): Row => [name, {
  'package.json': typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2), 'src/shop.ts': text, 'src/anchor.ts': anchor }, rows];
/** `pkg/mod.py` with one plain import, and one more file. */
const module = (name: string, use: string, more: Files = {}, rows: readonly string[] = []): Row => [name, {
  'pkg/__init__.py': '', 'pkg/mod.py': python, 'anchor.py': 'from pkg.mod import anchor\nanchor()\n', 'use.py': use, ...more }, rows];
/** `src/shop/api.rs` below a private module. */
const crate = (name: string, shop: string, rows: readonly string[] = []): Row => [name, {
  'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': `mod shop;\n${shop}\npub fn go() { shop::start() }\n`, 'src/shop/mod.rs': 'mod api;\nfn run() { api::anchor() }\npub fn start() { run() }\n',
  'src/shop/api.rs': 'pub fn hit() {}\npub fn anchor() {}\n' }, rows];
/** A package `@w/ui` beside the application that uses it. */
const workspace = (name: string, manifest: object, use: string, more: Files = {}, rows: readonly string[] = []): Row => [name, {
  'package.json': '{"private":true,"dependencies":{"kit":"workspace:@w/ui@*","react":"1"}}', 'ui/package.json': JSON.stringify({ name: '@w/ui', private: true, ...manifest }),
  'ui/src/main.ts': text, 'ui/src/anchor.ts': "import { anchor } from './main';\nanchor();\n", 'app/use.ts': use, ...more }, rows];

const spread = script('spreads a namespace', "import * as s from './shop';\nexport const t = { ...s };\n");
const table: readonly Row[] = [
  // A whole module as a value.
  spread, dead(spread, { 'use.ts': "import { anchor as a } from './shop';\nexport const t = { a };\n" }),
  script('spreads a namespace as properties', "import * as s from './shop';\nexport const t = <P {...s}/>;\n", {}),
  script('spreads a required module', "const s = require('./shop');\nmodule.exports = { ...s };\n"),
  script('calls a computed member', "import * as s from './shop';\ns?.[name]();\n"),
  script('stores a loaded module in a property', "c.shop = await import('./shop');\nObject.values(c.shop);\n"),
  script('stores a loaded module in this', "class A { async load() { this.mod = await import('./shop'); } }\n"),
  script('exports a loaded module', "export const lazy = await import('./shop');\n", { 'late.ts': "import { lazy } from './use';\nlazy.hit();\n" }),
  script('gives a required module to exports', "exports.shop = require('./shop');\n"),
  script('exports a module by import equals', "export import shop = require('./shop');\n"),
  script('re-exports a required module', "module.exports = require('./shop');\n", { 'late.js': "const { hit } = require('./use');\nhit();\n" }),
  script('asks for the type of a module', "const api = wrap<typeof import('./shop')>();\n", { 'late.ts': "import { api } from './use';\napi.hit();\n" }),
  script('exports a namespace', "export * as shop from './shop';\n"),
  script('takes the rest of a module', "const { anchor: a, ...rest } = await import('./shop');\n"),
  script('takes a computed name', "const { [name]: a } = require('./shop');\n"),
  script('hands a promise to then', "import('./shop').then(use);\n"),
  script('hands the promise of a pattern to then', "const { a } = await import('./shop')\n  .then(use);\n"),
  script('hands a module to a call', "const a = wrap(await import('./shop')).a;\n"),
  script('copies a module with Object.assign', "Object.assign(exports, require('./shop'));\n"),
  script('copies a module with __exportStar', "__exportStar(require('./shop'), exports);\n"),
  script('loads a module by a template', 'export const load = name => import(`./${name}`);\n'),
  script('finds modules by a pattern', "const all = import.meta.glob('./*.ts');\n"),
  script('names a module in a comment type', "/** @param {import('./shop').hit} a */\nexport const run = a => a;\n", { 'use.js': "import { run } from './use';\nrun();\n" }),
  ['a default import of a CommonJS module', { 'shop.cjs': 'exports.anchor = () => {};\nexports.hit = () => {};\n', 'use.mjs': "import shop from './shop.cjs';\nshop[name]();\n" }, []],
  script('a default import without a default export', "import shop from './shop';\nshop[name]();\n"),
  dead(script('forms that spell what they take', [
    "import { anchor as a } from './shop';", "import type { anchor } from './shop.js';", "import './shop';", "export { anchor as b } from './shop';",
    "const { anchor: c } = require('./shop');", "const { anchor: d } = await import('./shop');", "const e = (await import('./shop')).anchor;",
    "const f = require('./shop').anchor;", "type G = typeof import('./shop').anchor;", "type H = import('./shop').anchor;",
  ].join('\n') + '\n')),

  // Imports that nobody can place.
  ...[["import { hit } from '@store';\nhit();\n", 'a tsconfig alias'], ["import { hit } from '$lib';\nhit();\n", 'a SvelteKit alias'],
    ["import { hit } from '#db';\nhit();\n", 'a subpath import'], ["import { hit } from 'store/api';\nhit();\n", 'a webpack alias'],
    ["import * as s from '@store';\ns[name]();\n", 'a namespace behind an alias'], ["import * as l from '$lib';\nl[name]();\n", 'a namespace behind an alias that no setting names'], ["import * as s from '~/shop?component';\ns[name]();\n", 'a query'],
    ["import { hit } from './shop?raw';\nhit();\n", 'a query behind a relative path'],
  ].map(([use, name]) => script(name!, use!, { 'tsconfig.json': '{"compilerOptions":{"paths":{"@store":["./shop.ts"]}}}', 'webpack.config.js': "module.exports = { resolve: { alias: { store: '.' } } };\n" })),
  script('an alias in a Vite setting', "import * as s from '@store';\ns[name]();\n", { 'vite.config.ts': "export default { resolve: { alias: { '@store': './shop.ts' } } };\n" }),
  script('an alias in a webpack setting', "import * as s from '@store';\ns[name]();\n", { 'webpack.config.js': "module.exports = { resolve: { alias: { '@store': './shop.ts' } } };\n" }),
  ...["import * as s from 'store';\ns[name]();\n", "import { hit } from 'store';\nhit();\n"].map((use, at) =>
    script(`an alias that could be a package ${at}`, use, { 'vite.config.ts': "export default { resolve: { alias: { store: './shop.ts' } } };\n" })),
  // A namespace takes what stands behind it.
  dead(script('a namespace that is used by its members', "import * as S from './shop';\nlet a: S.anchor, b: S.anchor.more<typeof S.anchor>;\nuse(S.anchor(), <S.anchor.Part x={S?.anchor}/>);\nclass C extends S.anchor implements S.anchor {}\n".replace('<S.anchor.Part x={S?.anchor}/>', 'S?.anchor'))),
  ...['s[name]()', 'use({ s })', 'use(s)', 'type A = keyof typeof s', 'export { s }', 'export default s', 'const t = s', 'const { ...t } = s', 'for (const t in s) use(t)', 'use(s!)', "s['hi' + 't']()", 'let t; ({ t = s } = {})', 'use(s.default)', 'use(s.default.more)']
    .map(use => script(`a namespace in \`${use}\``, `import * as s from './shop';\ns.anchor();\n${use};\n`)),
  script('a member of a namespace', "import * as s from './shop';\ns.hit();\n"), script('a type of a namespace', "import * as s from './shop';\nlet a: s.hit;\n"),
  ['a tag of a namespace', { 'shop.ts': text, 'anchor.ts': anchor, 'use.tsx': "import * as s from './shop';\nuse(<s.hit/>);\n" }, []],
  ['a namespace in markup', { 'shop.ts': text, 'anchor.ts': anchor, 'use.svelte': "<script>\nimport * as s from './shop';\ns.anchor();\n</script>\n{s[name]}\n" }, []],
  ['a loaded CommonJS module by its default', { 'shop.cjs': 'exports.anchor = () => {};\nexports.hit = () => {};\n', 'use.mjs': "const s = (await import('./shop.cjs')).default;\ns[name]();\n" }, []],
  // An import that stands in a text is none, and one in the code of a template is.
  ...[['@store', '{"compilerOptions":{"paths":{"@store":["./shop.ts"]}}}'], ['store', '{}']].flatMap(([name, setting]) => {
    const code = `import * as s from '${name}'; s[name]();`, files = { 'tsconfig.json': setting! };
    return [['a string', `const a = "${code}";\n`], ['a template', `const a = \`${code}\`;\n`], ['a comment', `// ${code}\n`], ['JSDoc', `/** @type {import('${name}').hit} */\nconst a = 1;\n`]]
      .map(([where, use]) => dead(script(`\`${name}\` in ${where}`, use!, files)));
  }),
  script('code in a template', "const a = `x ${use(require('./shop'))} y`;\n"), dead(script('code in a template', "const a = `x ${require('./shop').anchor} y`;\n")),
  script('a path in a template', "const a = `x ${y} import('./shop') z`;\n"),
  // An alias leads where its setting says.
  ...([['tsconfig.json', (to: string) => `{"compilerOptions":{"paths":{"store":["./${to}.ts"]}}}`], ['tsconfig.json', (to: string) => `{"compilerOptions":{"baseUrl":"src","paths":{"store":["../${to}"],"x":["y"]}}}`],
    ['vite.config.ts', (to: string) => `export default { resolve: { alias: [{ find: 'store', replacement: path.resolve('${to}.ts') }, { find: 'x', replacement: 'y' }] } };\n`],
    ['vite.config.ts', (to: string) => `export default { resolve: { alias: [{ find: /^store$/, replacement: path.join(here, '${to}') }] } };\n`],
    ['webpack.config.js', (to: string) => `const path = require('path'), here = __dirname;\nmodule.exports = { resolve: { alias: { store$: path.resolve(here, '${to}'), x: 'y' } } };\n`],
    ['babel.config.js', (to: string) => `const here = __dirname;\nmodule.exports = { alias: { '^store/(.*)$': \`\${here}/$1\`, '^store$': \`\${here}/${to}\` } };\n`],
    ['webpack.config.js', (to: string) => `config.resolve.alias.set('store', path.join(here, '${to}'));\n`],
    ['metro.config.js', (to: string) => `module.exports = { resolver: { extraNodeModules: { 'store': path.join(__dirname, '${to}.ts') } } };\n`],
    ['babel.config.js', (to: string) => `module.exports = { plugins: [['module-resolver', { alias: [['store', '${to}.ts']] }]] };\n`],
    ['vite.config.ts', (to: string) => `export default { resolve: { alias: [{\n  replacement: path.resolve('${to}.ts'),\n  customResolver: null,\n  find: 'store',\n}] } };\n`],
    ['webpack.config.js', (to: string) => `config.resolve.alias['store'] = path.resolve(here, '${to}');\n`],
  ] as const).flatMap(([file, setting], at): Row[] => {
    const use = "import * as s from 'store';\ns[name]();\n", other = 'export const other = 1;\n';
    return [script(`an alias with a target in ${file} ${at}`, use, { [file]: setting('shop'), 'src/x.ts': '' }),
      dead(script(`an alias to another module in ${file} ${at}`, use, { [file]: setting('other'), 'other.ts': other, 'src/x.ts': '' }))];
  }),
  ['an alias for a folder in separate texts', { 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store/shop';\ns[name]();\n",
    'webpack.config.js': "module.exports = { resolve: { alias: { store: path.resolve(__dirname, 'src', 'lib') } } };\n" }, []],
  ['an alias that only another project has', { 'one/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'one/src/shop.ts': text, 'one/src/anchor.ts': anchor, 'one/src/use.ts': "import { anchor } from '@/shop';\nanchor();\n",
    'two/src/shop.ts': text, 'two/src/anchor.ts': anchor, 'two/src/use.ts': "import * as s from '@/shop';\ns[name]();\n" }, []],
  ['dead twin: the same alias in two projects', { 'two/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'one/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'one/src/shop.ts': text, 'one/src/anchor.ts': anchor, 'one/src/use.ts': "import { anchor } from '@/shop';\nanchor();\n",
    'two/src/shop.ts': text, 'two/src/anchor.ts': anchor, 'two/src/use.ts': "import * as s from '@/shop';\ns[name]();\n" }, ['one/src/shop.ts hit']],
  ['an alias for a folder behind a variable', { 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store/shop';\ns[name]();\n",
    'vite.config.ts': "const src = process.cwd() + '/src';\nexport default { resolve: { alias: { 'store/*': `${src}/lib/*` } } };\n" }, []],
  ['a base folder', { 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'use.ts': "import { anchor } from 'lib/shop';\nimport * as r from 'react';\nanchor(r);\n", 'tsconfig.json': '{"compilerOptions":{"baseUrl":"./src"}}' }, ['src/lib/shop.ts hit']],
  ...[['webpack.config.js', "module.exports = { resolve: { modules: [path.resolve(__dirname, 'src'), 'node_modules'] } };\n"], ['package.json', '{"private":true,"jest":{"modulePaths":["<rootDir>/src"]}}']].map(([file, setting]): Row =>
    [`a folder of modules in ${file}`, { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'use.ts': "import * as s from 'shop';\ns[name]();\n", [file!]: setting! }, []]),
  ['an alias in a tsconfig elsewhere', { 'app/shop.ts': text, 'app/anchor.ts': anchor, 'app/use.ts': "import * as s from 'store';\ns[name]();\n", 'app/tsconfig.json': '{"extends":"../tools/tsconfig.base.json"}',
    'tools/tsconfig.base.json': '{"compilerOptions":{"paths":{"store":["../app/shop.ts"]}}}' }, []],
  ['an alias for a package', { 'kit/package.json': '{"main":"./lib/shop.ts"}', 'kit/lib/shop.ts': text, 'kit/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store';\ns[name]();\n",
    'vite.config.ts': "export default { resolve: { alias: { store: path.resolve(__dirname, 'kit') } } };\n" }, []],
  ['an alias of a scope', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': "import * as s from '@app/shop';\ns[name]();\n", 'tsconfig.json': '{"compilerOptions":{"paths":{"@app/*":["lib/*"]}}}' }, []],
  ['a mapping for every name', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'use.ts': "import * as s from 'shop';\ns[name]();\n", 'tsconfig.json': '{"compilerOptions":{"paths":{"*":["./src/*"]}}}' }, []],
  ['$lib without a setting', { 'package.json': '{"private":true}', 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'src/more.ts': text, 'src/late.ts': "import { anchor } from './more';\nanchor();\n",
    'src/use.ts': "import * as s from '$lib/shop';\ns[name]();\n" }, ['src/more.ts hit']],
  dead(script('a setting that names a package without a target', "import * as s from 'store';\ns[name]();\n",
    { 'vite.config.ts': "export default { optimizeDeps: { include: ['store'] }, build: { external: ['store', 'x'] } };\n", 'texts/en.json': '{"store":"The store", "more":"./shop"}' })),
  dead(script('a dependency of another folder', "import * as s from 'store';\ns[name]();\n", { 'app/package.json': '{"dependencies":{"store":"^1"}}', 'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}', 'store/more.md': '' })),
  dead(script('a base folder that no setting names', "import * as s from 'store';\ns[name]();\n", { 'store/more.md': '' })),
  // A file that nobody can read whole keeps what it can import, and nothing else.
  script('a broken file with a path', "import * as s from './shop';\nconst = ;\ns[name]();\n"), script('a broken file with an alias', "import * as s from '@store';\nconst = ;\ns[name]();\n", { 'tsconfig.json': '{"compilerOptions":{"paths":{"@store":["./shop.ts"]}}}' }),
  dead(script('a broken file that spells what it takes', "import { anchor as a } from './shop';\nconst = ;\na();\n")),
  dead(script('a broken file about something else', "import * as s from '$lib';\nconst = ;\ns[name]();\n")),
  ['a folder by the base folder', { 'src/store/index.ts': text, 'src/store/anchor.ts': "import { anchor } from './index';\nanchor();\n", 'src/app/use.ts': "import * as s from 'store';\ns[name]();\n",
    'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' }, []],
  dead(script('a package that no manifest names', "import * as THREE from 'three';\nimport { Mesh } from 'three';\nconst hit = Mesh;\nuse(THREE, hit);\n",
    { 'texts/en.json': '{"count":"three files: \\"one\\" and three"}', 'page.mjs': 'export const page = `<script type="module">\n  import * as THREE from "three";\n  use(THREE);\n</script>`;\n' })),
  ['a folder behind an alias', { 'src/components/index.ts': text, 'src/components/use.ts': "import { anchor } from '.';\nanchor();\n",
    'src/app.ts': "import { hit } from '@components';\nhit();\n" }, []],
  ['a library that only a path mapping knows', { 'libs/payments/src/index.ts': text, 'libs/payments/src/use.ts': "import { anchor } from './index';\nanchor();\n",
    'app/use.ts': "import * as pay from '@org/pay';\npay[name]();\n", 'tsconfig.base.json': '{"compilerOptions":{"paths":{"@org/pay":["libs/payments/src/index.ts"]}}}' }, []],
  ['an import by the base folder', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'src/app/use.ts': "import { hit } from 'shop';\nhit();\n",
    'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' }, []],
  dead(script('a namesake with imports that everybody can place', '', { 'package.json': '{"private":true,"dependencies":{"react":"1","@org/pay":"^2"}}',
    'use.ts': "import * as React from 'react';\nimport { pay } from '@org/pay/api';\nimport fs, { readFile } from 'node:fs';\nimport * as path from 'path';\nimport './anchor';\nconst hit = 1;\nuse(hit, React, pay, fs, readFile, path);\n" })),
  script('a namesake with an import that nobody can place', "import { pay } from '$lib/pay';\nconst hit = 1;\npay(hit);\n"),
  ['a folder with a manifest of its own', { 'ui/lib/shop.ts': text, 'ui/lib/anchor.ts': anchor, 'ui/package.json': '{"main":"./lib/shop.ts"}',
    'use.ts': "import * as ui from './ui';\nui[name]();\n" }, []],
  ['two folders that act as one', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'gen/use.ts': "import * as shop from './shop';\nshop[name]();\n" }, []],
  ['a file for one platform', { 'btn.ios.ts': text, 'anchor.ts': "import { anchor } from './btn.ios';\nanchor();\n", 'use.ts': "import * as btn from './btn';\nbtn[name]();\n" }, []],
  ['a file for one platform beside a plain one', { 'btn.ios.ts': text, 'btn.ts': 'export const other = 1;\n', 'anchor.ts': "import { anchor } from './btn.ios';\nanchor();\n",
    'use.ts': "import { hit } from './btn';\nhit();\n" }, ['btn.ts other']],
  ['the folder itself', { 'all/index.ts': text, 'all/anchor.ts': "import { anchor } from './index';\nanchor();\n", 'all/use.ts': "import * as all from '.';\nall[name]();\n" }, []],
  ['the folder above', { 'all/index.ts': text, 'all/anchor.ts': "import { anchor } from './index';\nanchor();\n", 'all/in/use.ts': "import * as all from '..';\nall[name]();\n" }, []],
  ['dead twin: the folder above', { 'all/index.ts': text, 'all/in/anchor.ts': "import { anchor } from '..';\nanchor();\n" }, ['all/index.ts hit']],
  workspace('a package by its entry', { main: './src/main.ts' }, "import * as ui from '@w/ui';\nui[name]();\n"),
  workspace('a package by another name', { main: './src/main.ts' }, "import * as ui from 'kit';\nui[name]();\n"),
  workspace('a package by a built entry for one condition', { exports: { './m': { native: './dist/main.js', default: './src/anchor.ts' } } }, "import * as ui from '@w/ui/m';\nui[name]();\n"),
  workspace('a package by a pattern', { exports: { './*': './src/*.ts' } }, "import * as ui from '@w/ui/main';\nui[name]();\n"),
  workspace('dead twin: a package by its entry', { exports: { '.': './src/main.ts' } }, "import { anchor } from '@w/ui';\nimport * as React from 'react';\nanchor(React);\n", {}, ['ui/src/main.ts hit']),

  // Files that can import and that nobody parses.
  ...['mdx', 'html', 'vue', 'astro', 'svelte', 'ipynb'].map(kind => script(`a module named in .${kind}`, '', { [`page.${kind}`]: "<script>import * as s from './shop'</script>\n" })),
  dead(script('a page about something else', '', { 'page.html': '<p>nothing</p>\n', 'page.vue': "<script>import { other } from './other'</script>\n" })),
  script('a barrel named in a page', '', { 'all.ts': "export * from './shop';\n", 'late.ts': "import { anchor } from './all';\nanchor();\n", 'page.mdx': "import * as s from './all'\n" }),

  ...[{}, { exports: { './src/*': './src/*' } }].map(manifest => workspace('dead twin: a file of a package that is no module', manifest, "import url from '@w/ui/src/a.wasm?inline';\nuse(url);\n", { 'ui/src/a.wasm': 'x' }, ['ui/src/main.ts hit'])),

  // What a package gives to others.
  offered('main without a folder', { name: 'store', main: 'src/shop.ts' }), offered('an entry without an ending', { name: 'store', exports: { './shop': './src/shop' } }),
  offered('an entry with a star', { name: 'store', exports: { './*': './src/*' } }), offered('a built entry', { name: 'store', exports: { './shop': { import: './dist/shop.js' } } }),
  offered('an entry that nobody can place', { name: 'store', exports: { './shop': './dist/bundle.js' } }), offered('a manifest on one line', '{"name":"store","version":"1.0.0","main":"./src/shop.ts"}'),
  offered('a manifest that is no JSON', '{"name":"store",,}'),
  offered('dead twin: an entry for another file', { name: 'store', main: './src/anchor.ts' }, ['src/shop.ts hit']),
  offered('dead twin: a private package', { name: 'store', private: true, main: './src/shop.ts' }, ['src/shop.ts hit']),

  crate('pub use of a module', 'pub use shop::api;'), crate('pub use of a list', 'pub use shop::{api::{*}};'), crate('pub use behind a string', 'const A: &str = "src/*";\npub use shop::api::*;'),
  crate('pub use of a parent', 'pub use shop::*;'), crate('pub use of the crate', 'pub use crate::*;'),
  crate('dead twin: pub use in a string and of something else', 'const A: &str = "pub use shop::api::*;"; // pub use shop::api;\npub use std::fmt;', ['src/shop/api.rs hit']),
  crate('pub use in a macro', 'cfg_if! { if #[cfg(unix)] { pub use shop::api::*; } }'),
  ['Rust marks', { 'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': 'mod api;\npub fn run() { api::anchor() }\n',
    'src/api.rs': '#[no_mangle]\npub fn hit() {}\n#[used]\npub static HIT: u8 = 1;\npub fn anchor() {}\npub fn really_dead() {}\n' }, ['src/api.rs really_dead']],
  ['a renamed crate of a workspace', { 'Cargo.toml': '[workspace]\nmembers = ["one", "two"]\n', 'one/Cargo.toml': '[package]\nname = "one"\n', 'one/src/lib.rs': 'mod api;\npub fn run() { api::anchor() }\n',
    'one/src/api.rs': 'pub fn hit() {}\npub fn anchor() {}\n', 'two/Cargo.toml': '[package]\nname = "two"\n[dependencies]\nkit = { package = "one", path = "../one" }\n', 'two/src/main.rs': 'fn main() { kit::hit() }\n' }, []],

  module('getattr on a package', 'import pkg.mod\ngetattr(pkg.mod, n)\n'), module('import_module', "import importlib\nimportlib.import_module('pkg.mod')\n"),
  module('__import__', "__import__('pkg.mod', fromlist=['*'])\n"), module('an import behind another one', 'import sys; import pkg.mod as m\nm.__dict__[n]\n'),
  module('an import behind a condition', 'if x: import pkg.mod as m\nvars(m)\n'), module('a module from its package', 'from pkg import mod\nvars(mod)\n'),
  module('getattr on a module that passes it on', 'import more\ngetattr(more, n)\n', { 'more.py': 'from pkg.mod import *\n' }),
  module('a module path in a string', "PLUGINS = ['pkg.mod']\n"), module('getattr on the package above', 'import pkg\ngetattr(pkg.mod, n)\n'),
  module('a module by a computed path', "import importlib\nimportlib.import_module(f'pkg.{n}')\n"),
  module('__all__ that names a module', '', { 'pkg/__init__.py': "from . import mod\n__all__ = ['mod']\n" }), module('__all__ that names a name', '', { 'pkg/more.py': "__all__ = ['hit']\n" }),
  module('a relative import', '', { 'pkg/more.py': 'from .mod import hit\nhit()\n' }), module('an import for types', 'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from pkg.mod import hit\n'),
  module('a broken file', 'import pkg.mod\ndef (:\ngetattr(pkg.mod, n)\n'), module('dead twin: a broken file', 'def (:\n', {}, ['pkg/mod.py hit']),
  module('dead twin: names from a module', 'import os, json\nfrom pkg.mod import (\n    anchor as a,  # one\n)\na(os, json)\n', {}, ['pkg/mod.py hit']),

  ...([['a dot import', 'package main\n\nimport . "x.y/store/api"\n\nfunc main() { Hit() }\n'], ['a build tag', '//go:build never\n\npackage main\n\nimport "x.y/store/api"\n\nfunc main() { api.Hit() }\n'],
    ['a linked name', 'package main\n\nimport _ "unsafe"\n\n//go:linkname hit x.y/store/api.Hit\nfunc hit()\n']] as const).map(([name, use]): Row => [name, {
    'go.mod': 'module x.y/store\n', 'api/api.go': 'package api\n\nfunc Hit() {}\n\nfunc Anchor() {}\n', 'main.go': 'package main\n\nimport "x.y/store/api"\n\nfunc main() { api.Anchor() }\n', 'cmd/use.go': use }, []]),
  ['a replaced Go module', { 'go.mod': 'module x.y/store\n\nreplace x.y/api => ./api\n', 'api/go.mod': 'module x.y/api\n', 'api/api.go': 'package api\n\nfunc Hit() {}\n\nfunc Dead() {}\n',
    'main.go': 'package main\n\nimport "x.y/api"\n\nfunc main() { api.Hit() }\n' }, ['api/api.go Dead']],
  ['a Go name for C', { 'go.mod': 'module x.y/store\n', 'api/api.go': 'package api\n\nimport "C"\n\n//export Hit\nfunc Hit() {}\n\nfunc Dead() {}\n', 'main.go': 'package main\n\nimport "x.y/store/api"\n\nfunc main() { api.Run() }\n' }, ['api/api.go Dead']],

  // Names that a framework reads.
  script('a story', '', { 'Btn.stories.tsx': 'export const Primary = {};\n', 'list.ts': "import './Btn.stories';\n", 'shop.ts': 'export function anchor() {}\n' }),
  ...([
    ['a Remix root', 'app/root.tsx', ['ErrorBoundary', 'shouldRevalidate'], { 'package.json': '{"dependencies":{"@remix-run/react":"2"}}' }],
    ['a React Router route', 'app/routes/shop.tsx', ['loader', 'meta'], { 'package.json': '{"devDependencies":{"@react-router/dev":"7"}}' }],
    ['a Next page', 'app/page.tsx', ['metadata', 'dynamic', 'revalidate'], { 'package.json': '{"dependencies":{"next":"15"}}' }],
    ['a Next page below a manifest of its own', 'web/app/page.tsx', ['metadata', 'size'], { 'package.json': '{"dependencies":{"next":"15"}}', 'web/package.json': '{"private":true}' }],
    ['a Next page with settings alone', 'app/page.tsx', ['metadata'], { 'next.config.mjs': 'export default {};\n' }],
    ['a SvelteKit page', 'src/routes/page.ts', ['load', 'prerender'], { 'package.json': '{"devDependencies":{"@sveltejs/kit":"2"}}' }],
    ['an Astro page', 'src/pages/shop.ts', ['getStaticPaths', 'prerender'], { 'package.json': '{"dependencies":{"astro":"5"}}' }],
    ['a Storybook preview', '.storybook/preview.ts', ['decorators', 'parameters'], {}],
    ['an Expo screen', 'app/shop.tsx', ['unstable_settings', 'ErrorBoundary'], { 'package.json': '{"dependencies":{"expo-router":"4"}}' }],
  ] satisfies [string, string, string[], Files][]).flatMap(([name, path, read, settings]): Row[] => {
    const page = { [path]: [...read, 'idle'].map(name => `export const ${name} = 1;\n`).join(''), 'src/first.ts': `import '${'../' + path.replace(/\.tsx?$/, '')}';\n` };
    // The same names in a project that has the framework somewhere else, or not at all, are like any other.
    const moved = Object.fromEntries(Object.entries(settings).map(([file, text]) => ['other/' + file, text]));
    return [[name, { ...page, ...settings }, [`${path} idle`]], ...path.startsWith('.') ? [] : [[`dead twin: ${name}`, { ...page, ...moved }, [...read, 'idle'].map(name => `${path} ${name}`)] satisfies Row]];
  }),
  ['a handler of a request in any project', { 'api/shop.ts': 'export function GET() {}\nexport function idle() {}\n', 'api/all.ts': "import './shop';\n" }, ['api/shop.ts idle']],
  ['a Nuxt composable', { 'nuxt.config.ts': 'export default {};\n', 'composables/shop.ts': text, 'composables/anchor.ts': anchor, 'composables/late.ts': 'export default () => hit();\n' }, []],

  // Imports in the form of TypeScript's output.
  ['.mjs for .mts', { 'shop.mts': text, 'anchor.mts': "import { anchor } from './shop.mjs';\nanchor();\n", 'use.mts': "import { hit } from './shop.mjs';\nhit();\n" }, []],
  ['dead twin: .mjs for .mts', { 'shop.mts': text, 'anchor.mts': "import { anchor } from './shop.mjs';\nanchor();\n" }, ['shop.mts hit']],
  ['a barrel', { 'shop.ts': text, 'all.ts': "export * from './shop';\n", 'use.ts': "import { hit } from './all';\nhit();\n" }, ['shop.ts anchor']],
  ['dead twin: a barrel', { 'shop.ts': text, 'all.ts': "export * from './shop';\n", 'use.ts': "import { anchor } from './all';\nanchor();\n" }, ['shop.ts hit']],
  ['a barrel taken whole', { 'shop.ts': text, 'all.ts': "export * from './shop';\n", 'use.ts': "import { anchor } from './all';\nimport * as all from './all';\nall[name](anchor);\n" }, []],
  ['a namesake that leads to the module', { 'shop.ts': text, 'anchor.ts': "import './shop';\nconst hit = 1;\nuse(hit);\nimport { anchor } from './shop';\nanchor();\n" }, []],
  ['a default export', { 'shop.ts': 'export default function Unnamed() {}\n', 'use.ts': "import Shop from './shop';\nShop();\n" }, []],
  ['Python marks', { 'pkg/mod.py': 'def anchor(): pass\n@register\ndef routed(): pass\n@register\nclass Routed: pass\ndef idle(): pass\n', 'anchor.py': 'from pkg.mod import anchor\nanchor()\n' }, ['pkg/mod.py idle']],
  ['dead declarations of every kind', { 'shop.ts': 'export function anchor() {}\nexport const arrow = () => {};\nexport class Shelf {}\nexport interface Sold {}\nexport type Kind = string;\nfunction lone() {}\n', 'anchor.ts': anchor },
    ['shop.ts arrow', 'shop.ts Shelf', 'shop.ts Sold', 'shop.ts Kind', 'shop.ts lone']],
];

/** A checkout with these files and what a review of it reports, one text for each row. */
async function checkout(files: Files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'tracedecay-unused-')));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const put = async (files: Files) => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
  };
  git('init', '-q', '-b', 'main', '--template=');
  await put(files);
  const reader = createWorker({ projectId: 'test', workspaceRoot: root }, createRequire(import.meta.url)(nativeAddon));
  const review = async (filePath?: string) => {
    const answer = frame(await reader.query({ input: { projectCode: { operation: 'dead-code', limit: 200, ...(filePath && { filePath }) } } })) as unknown as ProjectCodeAnswer;
    return { rows: answer.nodes.map(row => `${row.path} ${row.name}`), notes: answer.coverage.limitations.join('\n') };
  };
  return { root, git, put, review, [Symbol.asyncDispose]: async () => { await reader.close(); await rm(root, { recursive: true, force: true }); } };
}

test('a review reports an export only when every way to its module is one that it understands', async () => {
  const wrong: string[] = [];
  for (let at = 0; at < table.length; at += 8) {
    await Promise.all(table.slice(at, at + 8).map(async ([name, files, rows]) => {
      await using shop = await checkout(files);
      const { rows: found } = await shop.review();
      if (JSON.stringify(found) !== JSON.stringify(rows)) wrong.push(`${name}: found [${found.join(', ')}], expected [${rows.join(', ')}]`);
    }));
  }
  assert.deepEqual(wrong.sort(), [], `${wrong.length} of ${table.length}`);
}, 120_000);

test('a review follows what changes between two requests and says what it could not follow', async () => {
  await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor });
  const { git, put, review, root } = shop, rows = async () => (await review()).rows, idle = ['shop.ts hit'], use = "import { hit } from './shop';\nhit();\n";
  git('add', '-A');
  git('commit', '-qm', 'one');
  assert.deepEqual(await rows(), idle);
  await put({ 'anchor.ts': anchor + use });
  assert.deepEqual(await rows(), [], 'an edit');
  await put({ 'anchor.ts': anchor, 'late.ts': use });
  assert.deepEqual(await rows(), [], 'an untracked file');
  await rename(join(root, 'late.ts'), join(root, 'later.ts'));
  assert.deepEqual(await rows(), [], 'a rename');
  git('checkout', '-qb', 'topic');
  git('add', '-A');
  git('commit', '-qm', 'two');
  await rm(join(root, 'later.ts'));
  const gone = await review();
  assert.deepEqual(gone.rows, idle, 'a deletion');
  assert.doesNotMatch(gone.notes, /could not be searched/);
  git('checkout', '-q', '-f', 'topic');
  assert.deepEqual(await rows(), [], 'a file that is back');
  git('checkout', '-q', 'main');
  assert.deepEqual(await rows(), idle, 'another branch');
  await put({ 'use.ts': "import * as all from '@store';\nall[name]();\n" });
  const kept = await review();
  assert.deepEqual(kept.rows, []);
  assert.match(kept.notes, /could not be placed[^\n]*: `@store` in use\.ts \(\d files\)/);
});

test('a review looks for more names than one pattern of Git holds', async () => {
  const names = Array.from({ length: 1500 }, (_, at) => `n${at}`.padEnd(100, 'x'));
  await using shop = await checkout({ 'shop.ts': text + names.map(name => `export const ${name} = 1;\n`).join(''), 'anchor.ts': anchor });
  const { rows, notes } = await shop.review();
  assert.ok(rows.length > 100, notes);
}, 60_000);

test('a review looks into tracked files that a sparse checkout leaves out', async () => {
  const use = "import { hit } from './shop';\nhit();\n", whole = "import * as all from './shop';\nall[name]();\n";
  for (const [away, rows] of [[use, []], [whole, []], ["import { other } from './shops';\n", ['shop.ts hit']]] as const) {
    await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor, 'away.ts': away });
    shop.git('add', '-A');
    shop.git('commit', '-qm', 'one');
    shop.git('update-index', '--skip-worktree', 'away.ts');
    await rm(join(shop.root, 'away.ts'));
    assert.deepEqual((await shop.review()).rows, rows, away);
  }
});

test('a review looks into submodules and says which ones it cannot search', async () => {
  const use = "import { hit } from '../../shop';\nhit();\n", whole = "import * as all from '../../shop';\nall[name]();\n";
  for (const [inside, rows] of [[use, []], [whole, []], ['export const other = 1;\n', ['shop.ts hit']]] as const) {
    await using part = await checkout({ 'use.ts': inside });
    part.git('add', '-A');
    part.git('commit', '-qm', 'one');
    await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor });
    shop.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', part.root, 'vendor/part');
    shop.git('add', '-A');
    shop.git('commit', '-qm', 'one');
    const here = await shop.review();
    assert.deepEqual([here.rows, /could not be searched/.test(here.notes)], [rows, false], inside);
    shop.git('submodule', '--quiet', 'deinit', '--force', 'vendor/part');
    const gone = await shop.review();
    assert.deepEqual(gone.rows, ['shop.ts hit']);
    assert.match(gone.notes, /could not be searched and can use what is reported: vendor\/part\./);
  }
});

test('a review reads more text than one search for declarations', async () => {
  const pads = Object.fromEntries(Array.from({ length: 132 }, (_, i) => [`pads/${i}.ts`, '\n'.repeat(1024 * 1024)]));
  await using shop = await checkout({ ...pads, 'src/shop.ts': text, 'src/anchor.ts': anchor });
  for (const path of [undefined, 'src/shop.ts']) {
    const { rows, notes } = await shop.review(path);
    assert.deepEqual(rows, ['src/shop.ts hit'], notes);
  }
}, 120_000);
