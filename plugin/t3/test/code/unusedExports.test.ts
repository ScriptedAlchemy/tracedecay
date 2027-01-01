// Which exports a review of the whole project may report. Every row is a checkout. In `shop` files, `hit` is used in a
// way that is easy to miss and must never be reported. Its twin is the same checkout without that use, or with one that
// spells what it takes. There `hit` is really dead, so a rule that keeps everything fails. A name that stands twice is
// never reported, so no twin spells `hit` again.
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { rename, rm, symlink } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { rs, test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { createWorker } from '../../engine.ts';
import { openStandaloneQueries } from '../../standalone.ts';
import { nativeAddon } from '../engineResources.mjs';
import type { ProjectCodeAnswer } from '../nativeFixture.ts';
import { checkout, type Files } from './reviewCheckout.ts';

type Row = readonly [name: string, files: Files, rows: readonly string[]];

const text = 'export function hit() {}\nexport function anchor() {}\n';
const anchor = "import { anchor } from './shop';\nanchor();\n";
const more = 'export function idle() {}\nexport function anchor() {}\n';
const python = 'def hit(): pass\ndef anchor(): pass\n';

/** `shop.ts` with one plain import, and one more file. */
const script = (name: string, use: string, more: Files = {}): Row => [name, { 'shop.ts': text, 'anchor.ts': anchor, 'use.ts': use, ...more }, []];
const dead = ([name, files]: Row, more: Files = {}, rows = ['shop.ts hit']): Row => [`dead twin: ${name}`, { ...files, ...more }, rows];
/** `src/shop.ts` in a package with this manifest. */
const offered = (name: string, manifest: object | string, rows: readonly string[] = [], more: Files = {}): Row => [name, {
  'package.json': typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2), 'src/shop.ts': text, 'src/anchor.ts': anchor, ...more }, rows];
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
    return [['a string', `const a = "${code}";\n`], ['a template', `const a = \`${code}\`;\n`], ['a comment', `// ${code}\n`]]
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
      // A script never says for certain where an alias leads.
      ...file.endsWith('.json') ? [dead(script(`an alias to another module in ${file} ${at}`, use, { [file]: setting('other'), 'other.ts': other, 'src/x.ts': '' }))] : []];
  }),
  ['an alias for a folder in separate texts', { 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store/shop';\ns[name]();\n",
    'webpack.config.js': "module.exports = { resolve: { alias: { store: path.resolve(__dirname, 'src', 'lib') } } };\n" }, []],
  ['an alias that only another project has', { 'one/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'one/src/shop.ts': text, 'one/src/anchor.ts': anchor, 'one/src/use.ts': "import { anchor } from '@/shop';\nanchor();\n",
    'two/src/shop.ts': text, 'two/src/anchor.ts': anchor, 'two/src/use.ts': "import * as s from '@/shop';\ns[name]();\n" }, []],
  ['dead twin: the same alias in two projects', { 'two/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'one/tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}', 'one/src/shop.ts': text, 'one/src/anchor.ts': anchor, 'one/src/use.ts': "import { anchor } from '@/shop';\nanchor();\n",
    'two/src/shop.ts': more, 'two/src/anchor.ts': anchor, 'two/src/use.ts': "import * as s from '@/shop';\ns[name]();\n" }, ['one/src/shop.ts hit']],
  ['an alias for a folder behind a variable', { 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store/shop';\ns[name]();\n",
    'vite.config.ts': "const src = process.cwd() + '/src';\nexport default { resolve: { alias: { 'store/*': `${src}/lib/*` } } };\n" }, []],
  ['a base folder', { 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'use.ts': "import { anchor } from 'lib/shop';\nimport * as r from 'react';\nanchor(r);\n", 'tsconfig.json': '{"compilerOptions":{"baseUrl":"./src"}}' }, ['src/lib/shop.ts hit']],
  ...[['webpack.config.js', "module.exports = { resolve: { modules: [path.resolve(__dirname, 'src'), 'node_modules'] } };\n"], ['package.json', '{"private":true,"jest":{"modulePaths":["<rootDir>/src"]}}']].map(([file, setting]): Row =>
    [`a folder of modules in ${file}`, { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'use.ts': "import * as s from 'shop';\ns[name]();\n", [file!]: setting! }, []]),
  ['an alias in a tsconfig elsewhere', { 'app/shop.ts': text, 'app/anchor.ts': anchor, 'app/use.ts': "import * as s from 'store';\ns[name]();\n", 'app/tsconfig.json': '{"extends":"../tools/tsconfig.base.json"}',
    'tools/tsconfig.base.json': '{"compilerOptions":{"paths":{"store":["../app/shop.ts"]}}}' }, []],
  ['an alias for a package', { 'kit/package.json': '{"main":"./lib/shop.ts"}', 'kit/lib/shop.ts': text, 'kit/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store';\ns[name]();\n",
    'vite.config.ts': "export default { resolve: { alias: { store: path.resolve(__dirname, 'kit') } } };\n" }, []],
  ['an alias of a declared package for a package here', { 'package.json': '{"private":true,"dependencies":{"store":"1"}}', 'kit/package.json': '{"main":"./lib/shop.ts"}', 'kit/lib/shop.ts': text, 'kit/lib/anchor.ts': anchor, 'use.ts': "import * as s from 'store';\ns[name]();\n",
    'tsconfig.json': '{"compilerOptions":{"paths":{"store":["./kit"]}}}' }, []],
  ['an alias of a scope', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': "import * as s from '@app/shop';\ns[name]();\n", 'tsconfig.json': '{"compilerOptions":{"paths":{"@app/*":["lib/*"]}}}' }, []],
  ['a mapping for every name', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'use.ts': "import * as s from 'shop';\ns[name]();\n", 'tsconfig.json': '{"compilerOptions":{"paths":{"*":["./src/*"]}}}' }, []],
  ...['import(`@far/kit/build/${d}.js`).then(use);\n', "use(require('far-kit/lib/' + d));\n"].map((use, at) => dead(script(`a computed path below a package from outside ${at}`, use))),
  ...['import(`@far/${d}`).then(use);\n', 'import(`@far/kit/${d}`).then(use);\n', 'import(`far/${d}`).then(use);\n'].map((use, at) => script(`a computed name behind what can be an alias ${at}`, use)),
  dead(script('a test that spells no folder', "import { anchor } from './shop';\nanchor();\n", { 'tests/a.ts': 'import(`@/${d}`).then(use);\n' })),
  dead(script('a package that code finds by its whole name', "const more = createRequire(require.resolve('@far/cli/package.json'));\nconst m = await import(pathToFileURL(more.resolve('@far/load')).href);\nuse(m);\n")),
  script('a module that code finds by its whole path', "const m = await import(pathToFileURL(path.resolve('./shop.ts')).href);\nuse(m);\n"), script('a path from the folder that a program starts in', "const m = await import(path.join('lib', 'shop'));\nuse(m);\n"),
  // A setting that nobody knows can give an alias any target, whatever it is called.
  ...[["import * as s from '@/parts/other';\ns[name]();\n", 'an alias that no setting names'], ["import * as s from 'far/parts/other';\ns[name]();\n", 'an alias without a target'], ["const { a } = await import('far/other');\nimport('far/other').then(use);\n", 'a remote module']]
    .map(([use, name]) => script(`${name} for a module that nothing here is called`, use!, { 'webpack.config.js': 'module.exports = { resolve: { alias: { far: find() } } };\n' })),
  ...['@/parts/shop', 'far/parts/shop', '@/shop'].map(from => script(`\`${from}\` with the name of a module`, `import * as s from '${from}';\ns[name]();\n`, { 'webpack.config.js': 'module.exports = { resolve: { alias: { far: find() } } };\n' })),
  ...['kit/shop/src/main.ts', 'kit/shop/main.ts', 'kit/shop.part.ts'].map((file): Row => [`an alias for a pattern that leads to ${file}`, { [file]: text, 'anchor.ts': `import { anchor } from './${file.slice(0, -3)}';\nanchor();\n`,
    'use.ts': "import * as s from '@kit/shop';\ns[name]();\n" }, []]),
  script('an alias for a whole path without a target', "import * as s from 'far/other';\ns[name]();\n", { 'webpack.config.js': "module.exports = { resolve: { alias: { 'far/other': find() } } };\n" }),
  script('an alias without a path', "import * as s from '#other';\ns[name]();\n"),
  // What code completes behind an alias can be any file below that folder, whatever its name.
  ...([["import(`@/locales/${lang}`).then(m => Object.values(m));\n"], ["import(`@/locales/messages-${lang}`).then(use);\n", 'src/locales/messages-en.ts'], ["import(`@/pages/${n}/index`).then(use);\n", 'src/pages/a/index.ts'],
    ["import(`@/${d}/cart`).then(use);\n", 'src/shop/cart.ts'], ["use(require('@/locales/' + d));\n"], ["const folder = '@/locales';\nuse(require(`${folder}/${d}`));\n"], ["require.context('@/locales', true, /\\.ts$/).keys().map(use);\n"],
    ["use(import.meta.glob('@/locales/*.ts'));\n"], ["use(import.meta.glob(['@/locales/*.ts']));\n"], ["use(import.meta.glob('@/**/cart.ts'));\n", 'src/shop/cart.ts'], ["import * as all from '@/locales/';\nuse(all);\n", 'src/locales/index.ts'],
    ["export * from '@/locales/';\n", 'src/locales/index.ts'], ["use(require(`~/locales/${d}`));\n"], ["use(require(`src/locales/${d}`));\n"], ["use(require(`@site/src/locales/${d}`));\n"],
  ] as [string, string?][]).flatMap(([use, file = 'src/locales/en.ts'], at): Row[] => ['src/main.js', 'app/main.js'].map(main => [`a computed path behind an alias ${at} in ${main}`,
    { 'package.json': '{"private":true}', [file]: text, 'src/x.ts': `import { anchor } from './${file.slice(4, -3)}';\nanchor();\n`, [main]: use, 'app/jsconfig.json': '{"compilerOptions":{"paths":{"other/*":["./src/*"]}}}' }, []])),
  // A setting can give a whole import any file.
  ...([['vite.config.ts', "export default { resolve: { alias: [{ find: /^@\\/api\\/client$/, replacement: path.resolve(__dirname, 'src/http/axios') }] } };\n"], ['vite.config.ts', 'export default { resolve: { alias: [{ find: /^@\\/api\\/client$/, replacement: find() }] } };\n'],
    ['build.mjs', "build({ plugins: [{ setup(b) { b.onResolve({ filter: /^@\\/api\\/client$/ }, () => ({ path: find() })); } }] });\n"], ['scripts/build.mjs', "build({ alias: { '@/api/client': './src/http/axios.ts' } });\n"],
    ['quasar.conf.js', "module.exports = { alias: { '@/api/client': find() } };\n"], ['gulpfile.js', "bundle({ alias: { '@/api/client': find() } });\n"], ['config/index.js', "module.exports = { alias: { '@/api/client': find() } };\n"],
  ] as const).flatMap(([file, setting], at): Row[] => [{}, { 'src/client/more.ts': '', 'src/old/client.ts': '' }].map((more, also) => [`a setting for a whole path ${at}${also ? ' beside its last name' : ''}`,
    { 'src/http/axios.ts': text, 'src/x.ts': "import { anchor } from './http/axios';\nanchor();\n", 'src/main.ts': "import * as all from '@/api/client';\nuse(all);\n", [file]: setting, ...more }, []])),
  ...([['@/feature-shop', { '@/feature-*': ['./libs/features/*/src/index.ts'] }], ['@shop', { '@*': ['./libs/features/*/src/index.ts'] }]] as const).flatMap(([from, paths]): Row[] => [
    [`a pattern that ends inside of a name for ${from}`, { 'libs/features/shop/src/index.ts': text, 'libs/features/shop/x.ts': "import { anchor } from './src';\nanchor();\n", 'main.ts': `import * as all from '${from}';\nuse(all);\n`, 'tsconfig.json': JSON.stringify({ compilerOptions: { paths } }) }, []],
    [`dead twin: a pattern that ends inside of a name for ${from}`, { 'libs/features/shop/src/index.ts': 'export const other = 1;\n', 'libs/more.ts': text, 'libs/x.ts': "import { anchor } from './more';\nanchor();\n", 'main.ts': `import * as all from '${from}';\nuse(all);\n`, 'tsconfig.json': JSON.stringify({ compilerOptions: { paths } }) }, ['libs/more.ts hit']]]),
  ...([['metro.config.js', "module.exports = { resolver: { resolveRequest(context, name) { switch (name) { case 'store': return { filePath: path.resolve(__dirname, 'src/shop') + '.ts' }; } } } };\n"],
    ['metro.config.js', "module.exports = { resolver: { resolveRequest(context, name) { if (name === 'store') return find(); } } };\n"], ['metro.config.js', "module.exports = { resolver: { resolveRequest(context, name) { if ('store' === name) return find(); } } };\n"],
    ['modulefederation.config.js', "module.exports = { shared: { store: { import: path.resolve(__dirname, 'src/shop') } } };\n"], ['modulefederation.config.js', 'const shared = { store: { singleton: true, import: find() } };\n'],
    ['config/next.config.base.js', "module.exports = { turbopack: { resolveAlias: { store: { browser: './src/shop.ts' } } } };\n"], ['webpack.config.js', 'module.exports = { resolve: { alias: { store: (() => find())() } } };\n'],
    ['webpack.config.js', "const store = require('path').resolve(find());\nmodule.exports = { resolve: { alias: { store } } };\n"], ['webpack.config.js', "const { store } = require('./paths');\nmodule.exports = { resolve: { alias: { store } } };\n"],
    ['webpack.config.js', 'module.exports = { resolve: { alias: { store: object } } };\n'], ['webpack.config.test.js', 'module.exports = { resolve: { alias: { store: find() } } };\n'], ['webpack.config.js', "const store = require('./paths');\nmodule.exports = { resolve: { alias: { store } } };\n"],
  ] as const).map(([file, setting], at): Row => [`a setting that names a package in another way ${at}`, { 'src/shop.ts': text, 'src/x.ts': "import { anchor } from './shop';\nanchor();\n", 'src/main.ts': "import * as all from 'store';\nuse(all);\n", [file]: setting }, []]),
  ...['fixtures', 'spec', 'testdata'].map((folder): Row => [`code of the project in a folder called ${folder}`, { 'src/shop.ts': text, 'src/x.ts': "import { anchor } from './shop';\nanchor();\n", [`src/${folder}/a.ts`]: "import * as all from '#store';\nuse(all);\n", 'src/main.ts': `import './${folder}/a';\n` }, []]),
  ...['expose-loader?exposes=x!./shop', '!!raw-loader!./shop', 'bundle-loader?lazy!./shop.ts'].map(from => script(`a loader in front of a path in \`${from}\``, `use(require('${from}'));\n`)),
  workspace('an entry of a package that is built from another file', { exports: { './shop': './dist/odd.js' } }, "import * as s from '@w/ui/shop';\nuse(s);\n"),
  workspace('dead twin: a folder with the name of an entry', { exports: { './shop': './dist/odd.js' } }, "import * as s from '@w/ui/shop';\nuse(s);\n", { 'app/shop/more.ts': more, 'app/shop/x.ts': "import { anchor } from './more';\nanchor();\n" }, ['app/shop/more.ts idle']),
  workspace('a computed path below a package', { exports: { './parts/*': './src/*.ts' } }, 'import(`@w/ui/parts/${d}`).then(use);\n'),
  // A declared package comes from outside, whatever a setting says about it.
  ...([['webpack.config.js', 'module.exports = { shared: { store: { singleton: true, version: deps.store } } };\n'], ['next.config.js', 'module.exports = { store: (config, { dev }) => find(config) };\n'],
    ['next.config.mjs', 'export default { a: 1, store: async config => find(config) };\n'], ['webpack.config.js', 'module.exports = { store: function (config) { return find(config); } };\n'],
    ['webpack.config.js', "const store = require('store');\nmodule.exports = { plugins: [new store.Plugin(find())] };\n"], ['webpack.config.js', "module.exports = { mode: store => find(store), b: find(a ? 'store' : 'b') };\n"],
    ['webpack.config.ts', "interface Options {\n  a: number\n  /** The store. */\n  store: any\n}\n"],
    ['src/webpack_config.rs', 'pub fn go() { let store = find(); store::go(); }\n'], ['webpack.config.js', 'module.exports = { plugins: [new Share({ shared: { a, store: { eager: true, requiredVersion: a.store } } })] };\n'],
  ] as const).map(([file, setting], at) => dead(script(`a setting without a path ${at}`, "import * as s from 'store';\ns[name]();\n", { [file]: setting, 'package.json': '{"private":true,"dependencies":{"store":"1"}}' }))),
  ...([['webpack.config.js', 'module.exports = { resolve: { alias: { store: find() } } };\n'], ['webpack.config.js', "module.exports = { resolve: { alias: { a: 'b', store: dev ? find('a') : find('b') } } };\n"],
    ['webpack.config.js', 'config.resolve.alias.store = find();\n'], ['webpack.config.js', "config.resolve.alias['store'] = find();\n"], ['webpack.config.js', "config.resolve.alias.set('store', find());\n"],
    ['webpack.config.js', "module.exports = { resolve: { alias: { store: require.resolve(find()) } } };\n"], ['webpack.config.js', 'const store = find();\nmodule.exports = { resolve: { alias: { store } } };\n'],
    ['babel.config.js', "module.exports = { plugins: [['module-resolver', { alias: { '^store$': ([, name]) => find(name) } }]] };\n"],
  ] as const).map(([file, setting], at) => script(`an alias with a value that nobody can follow ${at}`, "import * as s from 'store';\ns[name]();\n", { [file]: setting })),
  // A test can only mean what it names, and a fixture is what a test reads.
  dead(script('an import in a fixture', "import { anchor } from './shop';\nanchor();\n", { 'tests/fixture/one/input.js': "import * as s from '#other';\ns[name]();\n", 'src/__fixtures__/a.js': "export * from '$lib';\n", 'tests/full/input.js': "import * as s from '#other';\ns[name]();\n" })),
  script('a test that names an export behind an alias', "import { anchor } from './shop';\nanchor();\n", { 'tests/shop.js': "import * as s from '#other';\ns.hit();\n" }),
  script('a fixture that names the module', "import { anchor } from './shop';\nanchor();\n", { 'tests/fixtures/input.js': "import * as s from '@/shop';\ns[name]();\n" }),
  ['$lib without a setting', { 'package.json': '{"private":true}', 'src/lib/shop.ts': text, 'src/lib/anchor.ts': anchor, 'src/more.ts': more, 'src/late.ts': "import { anchor } from './more';\nanchor();\n",
    'src/use.ts': "import * as s from '$lib/shop';\ns[name]();\n" }, ['src/more.ts idle']],
  dead(script('a dependency of another folder', "import * as s from 'store';\ns[name]();\n", { 'app/package.json': '{"dependencies":{"store":"^1"}}', 'tsconfig.json': '{"compilerOptions":{"baseUrl":"."}}', 'store/more.md': '' })),
  dead(script('a base folder that no setting names', "import * as s from 'store';\ns[name]();\n", { 'store/more.md': '' })),
  // A file that nobody can read whole keeps what it can import, and nothing else.
  script('a broken file with a path', "import * as s from './shop';\nconst = ;\ns[name]();\n"), script('a broken file with an alias', "import * as s from '@store';\nconst = ;\ns[name]();\n", { 'tsconfig.json': '{"compilerOptions":{"paths":{"@store":["./shop.ts"]}}}' }),
  dead(script('a broken file that spells what it takes', "import { anchor as a } from './shop';\nconst = ;\na();\n")),
  dead(script('a broken file about something else', "import * as s from '$lib';\nconst = ;\ns[name]();\n")),
  ['a folder by the base folder', { 'src/store/index.ts': text, 'src/store/anchor.ts': "import { anchor } from './index';\nanchor();\n", 'src/app/use.ts': "import * as s from 'store';\ns[name]();\n",
    'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' }, []],
  dead(script('a package that no manifest names', "import * as THREE from 'three';\nimport { Mesh } from 'three';\nuse(THREE, Mesh);\n",
    { 'texts/en.json': '{"count":"three files: \\"one\\" and three"}', 'page.mjs': 'export const page = `<script type="module">\n  import * as THREE from "three";\n  use(THREE);\n</script>`;\n' })),
  ['a folder behind an alias', { 'src/components/index.ts': text, 'src/components/use.ts': "import { anchor } from '.';\nanchor();\n",
    'src/app.ts': "import { hit } from '@components';\nhit();\n" }, []],
  ['a library that only a path mapping knows', { 'libs/payments/src/index.ts': text, 'libs/payments/src/use.ts': "import { anchor } from './index';\nanchor();\n",
    'app/use.ts': "import * as pay from '@org/pay';\npay[name]();\n", 'tsconfig.base.json': '{"compilerOptions":{"paths":{"@org/pay":["libs/payments/src/index.ts"]}}}' }, []],
  ['an import by the base folder', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'src/app/use.ts': "import { hit } from 'shop';\nhit();\n",
    'tsconfig.json': '{"compilerOptions":{"baseUrl":"src"}}' }, []],
  script('a namesake with an import that nobody can place', "import { pay } from '$lib/pay';\nconst hit = 1;\npay(hit);\n"),
  ['a folder with a manifest of its own', { 'ui/lib/shop.ts': text, 'ui/lib/anchor.ts': anchor, 'ui/package.json': '{"main":"./lib/shop.ts"}',
    'use.ts': "import * as ui from './ui';\nui[name]();\n" }, []],
  ['two folders that act as one', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'gen/use.ts': "import * as shop from './shop';\nshop[name]();\n" }, []],
  ['a file for one platform', { 'btn.ios.ts': text, 'anchor.ts': "import { anchor } from './btn.ios';\nanchor();\n", 'use.ts': "import * as btn from './btn';\nbtn[name]();\n" }, []],
  ['a file for one platform beside a plain one', { 'btn.ios.ts': text, 'btn.ts': 'export const other = 1;\n', 'anchor.ts': "import { anchor } from './btn.ios';\nanchor();\n",
    'use.ts': "import { hit } from './btn';\nhit();\n" }, ['btn.ts other']],
  ...['ios', 'desktop', 'server'].map((platform): Row => [`a file for ${platform} that a page takes by its plain name`, { [`btn.${platform}.ts`]: text,
    'anchor.ts': `import { anchor } from './btn.${platform}';\nanchor();\n`, 'page.mdx': "import * as btn from './btn'\n" }, []]),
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
  // A folder needs a slash behind both the key and the target. Anything else is its index file.
  ...[{ exports: { './src/': './src/' } }, { exports: { '.': './src/index.ts', './': './' } }, { exports: { './code/': { import: './src/' } } }]
    .map((manifest, at) => offered(`an entry for a folder ${at}`, { name: 'store', ...manifest }, [], { 'src/index.ts': '' })),
  ...[{ main: './src/' }, { exports: { './src': './src' } }, { exports: { './src': './src/' } }, { exports: { './src/': './src' } }, { exports: { './lib/': './lib/' } }]
    .map((manifest, at) => offered(`dead twin: an entry for a folder ${at}`, { name: 'store', ...manifest }, ['src/shop.ts hit'], { 'src/index.ts': '', 'lib/x.ts': '' })),
  ...[{ '*': { '*': ['./src/*'] } }, { '>=4': { more: ['src/anchor.ts', './src/shop.ts'] } }, { '*': { '*': ['./dist/ts4/*'] } }]
    .map((typesVersions, at) => offered(`types for others ${at}`, { name: 'store', main: './src/anchor.ts', typesVersions })),
  ...[{ typesVersions: { '*': { '*': ['./types/*'], x: ['./types/x.ts'] } } }, { private: true, typesVersions: { '*': { '*': ['./src/shop.ts', './src/*'] } } }]
    .map((manifest, at) => offered(`dead twin: types for others ${at}`, { name: 'store', main: './src/anchor.ts', ...manifest }, ['src/shop.ts hit'], { 'types/x.ts': '' })),
  workspace('a package whose types for others stand elsewhere', { main: './src/main.ts', typesVersions: { '*': { '*': ['./src/other.ts'] } } }, "import * as ui from '@w/ui';\nui[name]();\n",
    { 'ui/src/other.ts': more, 'ui/src/late.ts': "import { anchor } from './other';\nanchor();\n" }, ['ui/src/other.ts idle']),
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
  ...[['setup.py', "from setuptools import setup\nsetup(package_dir={'': 'lib', 'acme': 'src'})\n"], ['setup.cfg', '[options]\npackage_dir =\n    = lib\n    acme = src\n'], ['pyproject.toml', '[tool.setuptools.package-dir]\nacme = "src"\n\n[tool.x]\nacme = "docs"\n']].flatMap(([file, setup]): Row[] =>
    ['import acme.mod as m\nall(vars(m))\n', 'from acme import mod\nall(vars(mod))\n', "import importlib\nall(vars(importlib.import_module('acme.mod')))\n", "import importlib\nall(vars(importlib.import_module(f'acme.{n}')))\n"].map((use, at) => [`a Python package in a folder of another name in ${file} ${at}`,
      { [file!]: setup!, 'src/__init__.py': '', 'src/mod.py': python, 'src/x.py': 'from .mod import anchor\nanchor()\n', 'run.py': use }, []])),
  ['dead twin: a Python package from outside with the last name of a folder', { 'src/utils/mod.py': python, 'src/x.py': 'from utils.mod import anchor\nanchor()\n', 'run.py': 'import more.utils as m\nall(vars(m))\n' }, ['src/utils/mod.py hit']],
  ...['spec = importlib.util.spec_from_file_location(f.stem, f)\n    all(importlib.util.module_from_spec(spec))\n', 'all(SourceFileLoader(f.stem, str(f)).load_module())\n'].flatMap((load, at): Row[] => ['main.py', 'app/main.py'].map(main => [`Python files that ${main} loads by their path ${at}`,
    { 'plugins/mod.py': python, 'plugins/x.py': 'from plugins.mod import anchor\nanchor()\n', [main]: `import importlib.util\nfrom pathlib import Path\nfor f in Path('plugins').glob('*.py'):\n    ${load}` }, []])),
  // A folder with the name of a package from outside.
  ...['import redis.asyncio as r\nall(vars(r))\n', 'import redis as r\nall(vars(r))\n', 'from redis import *\n'].map((use, at) => module(`dead twin: a package with the name of a folder ${at}`, use, { 'docs/redis/setup.py': '' }, ['pkg/mod.py hit'])),
  ...['import app.pkg.mod as r\nall(vars(r))\n', 'import app.mod as r\nall(vars(r))\n', 'import app.pkg as r\nall(vars(r))\n'].map((use, at) => module(`a package that a setting renames ${at}`, use, { 'app/more.py': '' })),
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

  // A namesake keeps an export, whatever else its file does.
  ...['constants/shop', 'domain/shop', 'events/x', 'stream/shop', 'three', '@org/pay'].map(name => script(`a namesake beside \`${name}\``, `import { pay } from '${name}';\nconst hit = 1;\npay(hit);\n`)),
  dead(script('whole modules of Node and of declared packages', '', { 'package.json': '{"private":true,"dependencies":{"three":"1"},"devDependencies":{"@types/estree":"1","@types/org__pay":"1"}}', 'use.ts': [...['fs/promises', 'path/posix', 'stream/web', 'timers/promises', 'util/types', 'node:test', 'three', 'three/addons', 'estree', '@org/pay']]
    .map((name, at) => `import * as a${at} from '${name}';\nuse(a${at});\n`).join('') })),
  ...['require(where)', 'import(where)', 'require(`./${where}/x.json`)', "import(where + '.js')", 'module.require(where)', 'wrap(require)', 'createRequire(import.meta.url)(where)', "require(path.join(path.dirname(__dirname), where, 'x.json'))"].map(load =>
    script(`a namesake beside \`${load}\``, `const hit = 1;\nuse(hit, ${load});\n`)),
  script('a namesake beside a loader with a name of its own', 'const load = createRequire(import.meta.url);\nconst hit = 1;\nuse(hit, load(where));\n'),
  dead(script('a load of code that a text holds', "const code = 'data:text/javascript,' + where;\nall(import(code), import('https://x.y/' + where), import.meta.glob('./ä/*.ts'));\n")),
  ...["'src/lib/shop.hit'", "'shop.hit'", "'./shops#hit'", "'hit'", '"a hit b"', '`${where}.hit`'].map(text => script(`a namesake in the text ${text}`, `const hit = 1;\nuse(hit, ${text});\n`)),
  ['a namesake in an attribute', { 'shop.ts': text, 'anchor.ts': anchor, 'use.tsx': "const hit = 1;\nuse(hit, <Route run='shop.hit'/>);\n" }, []],
  ...['nuxt', 'nitropack', 'wxt', 'unplugin-auto-import', 'unimport'].map(name => ['a name that `' + name + '` imports by itself',
    { 'package.json': `{"private":true,"devDependencies":{"${name}":"1"}}`, 'app/shop.ts': text, 'app/anchor.ts': anchor, 'app/use.ts': 'export default () => hit();\n' }, []] satisfies Row),
  ...['nitro', 'wxt'].map(name => ['a name that the setting of ' + name + ' imports', { [`${name}.config.ts`]: 'export default {};\n', 'app/shop.ts': text, 'app/anchor.ts': anchor, 'app/use.ts': 'export default () => hit();\n' }, []] satisfies Row),

  // What a computed path can mean.
  ...["require(path.join(__dirname, 'lib', 'shop'))", "require(__dirname + '/lib/shop')", 'import(`./${where}/shop`)', "require(path.resolve(where, 'shop.js'))", "import(new URL('./lib/shop.ts', import.meta.url).href)",
    "require(path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', where))", "require([__dirname, 'lib', 'shop'].join('/'))", 'import(`${where}op`)', "createRequire(import.meta.url)('./lib/shop')", 'import(`./lib/shop.js?at=${Date.now()}`)', "import('file://' + path.join(__dirname, 'lib', 'shop.js'))", "System.import('./lib/' + where)", "jest.requireActual(where + '/shop')"]
    .map((load): Row => [`computed: \`${load}\``, { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': `all(${load});\n` }, []]),
  ['computed: a loader with another name', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': "const load = require;\nall(load(path.join(__dirname, 'lib', 'shop')));\n" }, []],
  ['computed: a path from a line above', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': "const here = __dirname;\nconst file = path.join(here, 'lib', 'shop');\nall(require(file));\n" }, []],
  ...["for (const name of ['shop', 'cart']) all(require(name));", "const names = ['shop'];\nnames.map(name => all(require(name)));", "const names = { a: 'shop' };\nall(require(names[where]));", "function load(name) { return require(name); }\nall(load('shop'));", "const load = (name: string) => import(name);\nall(load('shop'));",
    "class Loader { load(name) { return require(name); } }\nall(new Loader().load('shop'));", "const loader = { load: name => import(name) };\nall(loader.load('shop'));", "const load = (name = 'shop') => import(name);\nall(load());", "let name = './lib/';\nname += 'shop';\nall(require(name));"]
    .map((use, at): Row => [`computed: a name from a list or a call ${at}`, { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': use + '\n' }, []]),
  // A script that its parser gave up on still loads what its texts name.
  ...["for (const name of ['shop']) all(require(name));", "for (const name of readdirSync('lib')) all(require(name));"].flatMap((use, at): Row[] => ['', 'const = ;\n'].map(broken =>
    [`computed: a name from a list in a ${broken ? 'broken' : 'whole'} file ${at}`, { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': `${use}\n${broken}` }, []])),
  ['dead twin: a name from a list in a broken file', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': "for (const name of ['cart']) all(require(name));\nconst = ;\n" }, ['lib/shop.ts hit']],
  ...["globSync('./lib/*.ts')", "globSync('lib/**/*.ts')"].map((glob): Row => [`computed: files of \`${glob}\``, { 'one/lib/shop.ts': text, 'one/lib/anchor.ts': anchor, 'one/use.ts': `for (const file of ${glob}) all(await import(file));\n` }, []]),
  ['dead twin: a glob of files in a text or of another project', { 'one/lib/shop.ts': text, 'one/lib/anchor.ts': anchor, 'one/lint.ts': "all(['**/*.ts', 'lib/*.ts']);\n", 'one/late.ts': "all('*', '**/*.ts', await import(where));\n", 'two/use.ts': "for (const file of globSync('lib/**/*.ts')) all(await import(file + '.ts'));\n" }, ['one/lib/shop.ts hit']],
  ['dead twin: computed paths to other files', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'other/x.ts': '', 'use.ts':
    "all(require(path.join(__dirname, 'other', where)), require(__dirname + '/lib/cart'), import(`./${where}/workshop`), require(path.join(where, 'shop.json')), import(new URL('./other/shop.ts', import.meta.url).href));\n" }, ['lib/shop.ts hit']],
  ...["['./{lib,app}/*.ts']", "'./lib/**/shop.ts'", "['./lib/*.ts', '!./lib/x.ts']", "'/lib/s?op.ts'"].map((glob): Row => [`a pattern ${glob}`, { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'use.ts': `all(import.meta.glob(${glob}));\n` }, []]),
  ['dead twin: patterns for other files', { 'lib/shop.ts': text, 'lib/anchor.ts': anchor, 'other/x.ts': '', 'use.ts': "all(import.meta.glob(['./{app,other}/*.ts', './*.ts', './lib/*.tsx', './lib/s*.route.ts']));\n" }, ['lib/shop.ts hit']],
  ...["importlib.import_module('pkg.' + n)", "importlib.import_module(f'.{n}', 'pkg')", "importlib.import_module('pkg.%s' % n)", "importlib.import_module('pkg.{}'.format(n))", "__import__('pkg.' + n)", 'importlib.import_module(n)',
    '[m for m in pkgutil.iter_modules(pkg.__path__)]'].map(load => module(`computed: \`${load}\``, `import importlib, pkgutil\nall(${load})\n`)),
  module('computed: a Python loader with another name', "from importlib import import_module as load\nall(load('pkg.' + n))\n"),
  ['computed: a Python name from a line above', { 'pkg/mod.py': python, 'anchor.py': 'from pkg.mod import anchor\nanchor()\n', 'tools/use.py': "name = 'pkg.' + n\nall(importlib.import_module(name))\n" }, []],
  ['computed: a Python name below the own package', { 'pkg/mod.py': python, 'anchor.py': 'from pkg.mod import anchor\nanchor()\n', 'pkg/use.py': 'all(importlib.import_module(name))\n' }, []],
  ['computed: a Python name behind __name__', { 'pkg/mod.py': python, 'anchor.py': 'from pkg.mod import anchor\nanchor()\n', 'pkg/__init__.py': "all(importlib.import_module(f'{__name__}.{n}'))\n" }, []],
  ['dead twin: computed Python names of other packages', { 'pkg/mod.py': python, 'anchor.py': 'from pkg.mod import anchor\nanchor()\n', 'other/x.py': '', 'other/use.py':
    "all(importlib.import_module('other.' + n), importlib.import_module(n), importlib.import_module(f'.{n}', __package__))\n" }, ['pkg/mod.py hit']],

  // A module that a text names, and one that looks into itself.
  ...["app.config.from_object('config')", "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config')", "app.config_from_object('config')", "run_path('config.py')"].map((use): Row => [`a Python module in \`${use}\``,
    { 'config.py': python, 'anchor.py': 'from config import anchor\nanchor()\n', 'use.py': use + '\n' }, []]),
  ['dead twin: a text with more than the name of a Python module', { 'config.py': python, 'anchor.py': 'from config import anchor\nanchor()\n', 'use.py': "print('the config', 'configs')  # 'config'\n" }, ['config.py hit']],
  ...([['app.yaml', 'worker: pkg.mod\n'], ['pyproject.toml', '[tool.x]\nplugins = ["pkg.mod"]\n'], ['setup.cfg', '[x]\nrun = pkg.mod:anchor\n'], ['alembic.ini', 'x = pkg.mod\n'], ['.env', 'SETTINGS=pkg.mod\n'], ['Dockerfile', 'CMD ["gunicorn", "pkg.mod:app"]\n'], ['run.sh', 'python -m pkg.mod\n']] as const)
    .flatMap(([file, line]) => [module(`a Python module in ${file}`, '', { [file]: line }), module(`dead twin: another Python module in ${file}`, '', { [file]: line.replace('pkg.mod', 'pkg.mode') }, ['pkg/mod.py hit'])]),
  ...['globals()[n]()', 'vars()[n]()', 'getattr(sys.modules[__name__], n)()', 'inspect.getmembers(sys.modules[__name__])'].map((look): Row => [`a module that looks into itself with \`${look}\``,
    { 'pkg/mod.py': `${python}def run(n): ${look}\n`, 'anchor.py': 'from pkg.mod import anchor, run\nanchor(run)\n' }, []]),
  ['dead twin: a module that looks into something else', { 'pkg/mod.py': `${python}def run(n): vars(n), getattr(n, 'x')\n`, 'anchor.py': 'from pkg.mod import anchor, run\nanchor(run)\n' }, ['pkg/mod.py hit']],

  // A setting that names code to load.
  ...([['drizzle.config.ts', "export default { schema: 'src/db/shop.ts' };\n"], ['drizzle.config.ts', "export default { schema: './src/db' };\n"], ['ormconfig.json', '{"entities": ["src/**/s*.ts"]}'], ['ormconfig.js', "module.exports = { entities: [path.join(__dirname, 'src', 'db', '*.ts')] };\n"],
    ['knexfile.js', "module.exports = { migrations: { directory: './src/db' } };\n"], ['app.config.ts', "export default { plugins: ['./src/{db,x}/*.ts'] };\n"], ['app.config.ts', "const root = where();\nexport default { routes: `${root}/src/db` };\n"]] as const)
    .map(([file, setting], at): Row => [`a loaded folder in ${file} ${at}`, { [file]: setting, 'src/db/shop.ts': text, 'src/db/anchor.ts': anchor }, []]),
  ['dead twin: folders that a setting only lists', { 'app.config.ts': "export default { include: ['src/**'], schema: './src/other', plugins: ['react'], tasks: { build: { inputs: ['src/**', 'src/db/**'] } }, routes: '/' };\n", 'src/other/x.ts': '', 'src/db/shop.ts': text, 'src/db/anchor.ts': anchor }, ['src/db/shop.ts hit']],
  ...([['tool.json', '{"run":"src/shop.ts"}'], ['tool.json', '{"run":["./src/shop"]}'], ['package.json', '{"private":true,"scripts":{"go":"node src/shop.js --x"}}'], ['package.json', '{"private":true,"jest":{"main":["./dist/shop.js"]}}']] as const)
    .map(([file, setting], at): Row => [`the path of a module in ${file} ${at}`, { [file]: setting, 'src/shop.ts': text, 'src/anchor.ts': anchor }, []]),
  ['dead twin: other paths in JSON', { 'package.json': '{"private":true,"scripts":{"go":"node src/shops.js other/shop.css"},"files":["src/shop.ts"]}', 'texts.json': '{"shop":"shop","a":"/shop/all","b":"@x/shop","c":"other/shop"}', 'src/shop.ts': text, 'src/anchor.ts': anchor }, ['src/shop.ts hit']],
  script('a path from the root of the project in a text', "run('./x', 'src/lib/more.ts');\n", { 'src/lib/more.ts': text, 'src/lib/late.ts': "import { anchor } from './more';\nanchor();\n", 'shop.ts': 'export function anchor() {}\n' }),

  // Git takes only ASCII letters, digits and `_` for a word.
  ...['über hit', 'hit漢', 'überühitü', 'a.hit$b', '(hit)'].map(words => script(`a name in the text \`${words}\``, '', { 'notes.md': words + '\n' })),
  dead(script('a name in a text', '', { 'notes.md': 'hits _hit hit_ hit2 übhit hitü2x Hit\n'.replace('hitü2x', 'xhitü2x') })),
  ['names that begin alike', { 'shop.ts': text + 'export const hi = 1;\nexport const hits = 1;\nexport const hit_2 = 1;\n', 'anchor.ts': anchor, 'notes.md': 'hits\n' }, ['shop.ts hit', 'shop.ts hi', 'shop.ts hit_2']],

  // An alias whose target stands behind a value.
  ...(["path.join(where, 'shop')", '`${where}/shop`', 'where', "where('./shop')"]).flatMap(target => ["import * as s from 'store';\ns[name]();\n", "import { hit } from 'store';\nhit();\n"].map((use, at) =>
    script(`an alias for \`${target}\` ${at}`, use, { 'vite.config.ts': `export default { resolve: { alias: { store: ${target} } } };\n` }))),

  script('an alias in a part of a setting', "import * as s from 'store';\ns[name]();\n", { 'build/webpack.common.js': "module.exports = { resolve: { alias: { store: path.join(__dirname, '../shop') } } };\n" }),

  // A file that Rust names.
  ['a path of a Rust module', { 'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': 'mod api;\n#[path = "api.rs"]\npub mod more;\npub fn run() { api::anchor() }\n', 'src/api.rs': 'pub fn hit() {}\npub fn anchor() {}\n' }, []],
  ['an included Rust file', { 'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': 'mod api;\nmod more { include!("api.rs"); }\npub fn run() { api::anchor() }\n', 'src/api.rs': 'pub fn hit() {}\npub fn anchor() {}\n' }, []],
  ['dead twin: other files that Rust names', { 'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': 'mod api;\n#[path = "more.rs"]\nmod more;\nconst A: &str = include_str!("api.rs");\npub fn run() { api::anchor() }\n', 'src/more.rs': '', 'src/api.rs': 'pub fn hit() {}\npub fn anchor() {}\n' }, ['src/api.rs hit']],
  ['a type in a comment of JavaScript', { 'shop.ts': text, 'anchor.ts': anchor, 'use.js': "/** @type {import('@store').hit} */\nexport const a = 1;\n", 'tsconfig.json': '{"compilerOptions":{"paths":{"@store":["./shop.ts"]}}}' }, []],

  // A file that says in its first lines that it is generated is not reviewed.
  ...['// AUTO-GENERATED. DO NOT EDIT.', '/* Autogenerated - do not modify. */'].map(line => [`a header \`${line}\``, { 'shop.ts': `${line}\n${text}`, 'anchor.ts': anchor }, []] satisfies Row),
  ...['// Generated reports. Do not edit the template.', '// Auto-generated. Do not edit the template.'].map(line => [`dead twin: a header \`${line}\``, { 'shop.ts': `${line}\n${text}`, 'anchor.ts': anchor }, ['shop.ts hit']] satisfies Row),

  // A file that computes what it loads can hand any folder that it names to a loader.
  ...["glob.sync(path.join(__dirname, 'parts', '*.ts')).forEach(f => use(require(f)));", "const loadDir = dir => fs.readdirSync(dir).forEach(f => use(require(path.resolve(dir, f))));\nloadDir('parts');",
    "const dir = prod ? 'other' : 'parts';\nfor (const f of fs.readdirSync(dir)) use(await import(f));", "class Loader { dir = 'parts'; load() { return fs.readdirSync(this.dir).map(f => require(f)); } }", "const dir = 'parts';\nexport const load = name => require(path.resolve(root, dir, name));"]
    .flatMap((use, at): Row[] => [['parts', []], ['other', ['src/parts/shop.ts hit']]].map(([folder, rows]) => [`${rows!.length ? 'dead twin: ' : ''}a folder that code names ${at}`,
      { 'src/parts/shop.ts': text, 'src/parts/anchor.ts': anchor, 'src/other/x.ts': '', 'src/use.ts': use.replace("'other'", "'more'").replace("'parts'", `'${folder as string}'`) + '\n' }, rows as string[]])),

  // A command is no entry of a package, and two folders can hold a package of the same name.
  ...[[{ bin: './cli.js' }, []], [{ bin: './cli.js', main: './more.ts' }, ['ui/index.ts hit']]].map(([manifest, rows]): Row => [`${(rows as string[]).length ? 'dead twin: ' : ''}a package with a command`, {
    'package.json': '{"private":true}', 'ui/package.json': JSON.stringify({ name: '@w/ui', private: true, ...manifest }), 'ui/index.ts': text, 'ui/more.ts': "import { anchor } from './index';\nanchor();\n", 'app/use.ts': "import * as ui from '@w/ui';\nui[name]();\n" }, rows as string[]]),
  ...['demo/kit', 'zoo/kit'].map(folder => workspace(`two packages with one name, the other in ${folder}`, { main: './src/main.ts' }, "import * as ui from '@w/ui';\nui[name]();\n", { [`${folder}/package.json`]: '{"name":"@w/ui","private":true,"main":"./index.ts"}', [`${folder}/index.ts`]: '' })),

  // Text that no parser reads.
  ...([['guide.md', "<script setup>\nimport * as s from './src/shop'\n</script>\n"], ['bin/cli', "#!/usr/bin/env node\nuse(require('../src/shop'));\n"], ['pages/a.astro', "---\nimport * as s from '../src/shop';\n---\n{s[name]}\n"],
    ['notes.ipynb', '{"cells":[{"source":["import * as s from \'./src/shop.ts\'"]}]}'], ['page.html', '<script type="module" src="/src/shop.ts"></script>\n'], ['tool.json', '{"run":"gen --schema=src/shop.ts"}'], ['Makefile', 'gen:\n\tgen --schema=src/shop.ts\n']] as const)
    .flatMap(([file, use]): Row[] => [use, use.replace('shop', 'shops')].map((use, at) => [`${at ? 'dead twin: ' : ''}a module named in ${file} by \`${use.split('\n').find(line => line.includes('shop'))}\``, { 'src/shop.ts': text, 'src/anchor.ts': anchor, [file]: use }, at ? ['src/shop.ts hit'] : []])),
  ['dead twin: a document that tells about a module', { 'src/shop.ts': text, 'src/anchor.ts': anchor, 'README.md': 'The code is in `src/shop.ts` and src/shop.ts.\n' }, ['src/shop.ts hit']],
  ['the folder of an index file named in a page', { 'src/shop/index.ts': text, 'src/shop/anchor.ts': "import { anchor } from './index';\nanchor();\n", 'page.mdx': "import * as s from './src/shop'\n" }, []],
  ['the folder of an index file taken by a page in it', { 'src/shop/index.ts': text, 'src/shop/anchor.ts': "import { anchor } from './index';\nanchor();\n", 'src/shop/page.mdx': "import * as s from '.'\n" }, []],
  ...['@w/ui', '@w/more'].map((name, at) => workspace(`${at ? 'dead twin: ' : ''}a package named in a page`, { main: './src/main.ts' }, '', { 'app/page.mdx': `import * as ui from '${name}'\n` }, at ? ['ui/src/main.ts hit'] : [])),

  // Settings that name a package in a way that nobody follows.
  ...([['tools/bundle.mjs', "bundle({ alias: { store: path.resolve('src/shop.ts') } });\n"], ['tools/bundle.mjs', "const known = { store: path.resolve('src/shop.ts') };\nbundle({ alias: { ...known } });\n"], ['webpack.config.js', "const name = 'store';\nmodule.exports = { resolve: { alias: { [name]: path.resolve('src/shop.ts') } } };\n"],
    ['vite.config.ts', "export default { resolve: { alias: [{ find: /^(store|shop)$/, replacement: path.resolve('src/$1.ts') }] } };\n"], ['webpack.config.js', "module.exports = { resolve: { alias: {\n  store:\n    dev\n      ? path.resolve('src/other.ts')\n      : path.resolve('src/shop.ts'),\n} } };\n"],
  ] as const).map(([file, setting], at): Row => [`an alias that takes more to read ${at}`, { 'src/shop.ts': text, 'src/other.ts': '', 'src/anchor.ts': anchor, 'src/use.ts': "import * as s from 'store';\ns[name]();\n", [file]: setting }, []]),
  ['a script of a manifest with the name of an alias', { 'package.json': '{"private":true,"scripts":{"api":"./tools/api.sh"}}', 'tools/api.sh': '', 'webpack.config.js': 'module.exports = { resolve: { alias: { api: find() } } };\n', 'src/shop.ts': text, 'src/anchor.ts': anchor, 'src/use.ts': "import * as s from 'api';\ns[name]();\n" }, []],

  // Files that a tool finds by a pattern.
  ...["const q = gql`query A { a }`;\nuse(q);\n", 'const q = 1;\nuse(q);\n'].map((query, at): Row => [`${at ? 'dead twin: ' : ''}documents of GraphQL`, { 'codegen.ts': "export default { documents: ['src/**/*.ts'] };\n", 'src/shop.ts': text + query, 'src/anchor.ts': anchor }, at ? ['src/shop.ts hit'] : []]),
  ...["__dirname + '/../**/*.entity{.ts,.js}'", "'dist/**/*.entity.js'", "'dist/**/*.view.js'"].map((glob, at): Row => [`${at === 2 ? 'dead twin: ' : ''}entities of Nest behind ${glob}`, { 'src/app/app.module.ts': `export const options = { entities: [${glob}] };\n`, 'src/shop.entity.ts': text, 'src/anchor.ts': "import { anchor } from './shop.entity';\nanchor();\n" }, at === 2 ? ['src/shop.entity.ts hit'] : []]),

  ...["from django.utils.module_loading import import_string\nall(import_string(f'pkg.mod.{n}'))\n", "import pydoc\nall(pydoc.locate('pkg.' + n))\n", "import importlib.util\nall(importlib.util.find_spec(f'pkg.{n}'))\n", "import runpy\nall(runpy.run_module(f'pkg.{n}'))\n", "import importlib\nload = importlib.import_module\nall(load(f'pkg.{n}'))\n",
    "import importlib\nall(map(importlib.import_module, [f'pkg.{n}']))\n"].map((use, at) => module(`computed: a Python loader ${at}`, use)),
  ...['use(core.mod)', 'getattr(core, n)', 'core.mod.anchor()'].map((use, at): Row => [`${at === 2 ? 'dead twin: ' : ''}a module of a package in \`${use}\``, { 'acme/__init__.py': '', 'acme/core/__init__.py': 'from .mod import anchor\n', 'acme/core/mod.py': python, 'use.py': `from acme import core\n${use}\n` }, at === 2 ? ['acme/core/mod.py hit'] : []]),
  ...([['.env', 'FLASK_APP=server\n'], ['Dockerfile', 'ENV DJANGO_SETTINGS_MODULE=server\n']] as const).flatMap(([file, line]) => [line, line.replace('server', 'servers')].map((line, at): Row => [`${at ? 'dead twin: ' : ''}\`${line.trim()}\` in ${file}`, { 'server.py': python, 'anchor.py': 'from server import anchor\nanchor()\n', [file]: line }, at ? ['server.py hit'] : []])),
  ...['__name__', "'other'"].map((name, at): Row => [`${at ? 'dead twin: ' : ''}from_object(${name})`, { 'server.py': `${python}def run(app): app.config.from_object(${name})\n`, 'other.py': '', 'anchor.py': 'from server import anchor, run\nanchor(run)\n' }, at ? ['server.py hit'] : []]),

  ...([['a function in a macro', 'generate! { fn hit(); }\n', []], ['a type with a derived builder', '#[derive(derive_builder::Builder)]\npub struct Hit { pub a: u8 }\n', []], ['dead twin: a type that derives something else', '#[derive(Debug)]\npub struct Hit { pub a: u8 }\n', ['src/api.rs Hit']]] as const)
    .map(([name, code, rows]): Row => [name, { 'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': 'mod api;\npub fn run() { api::anchor() }\n', 'src/api.rs': `pub fn anchor() {}\n${code}` }, rows]),
  ...['with = "api"', 'with = "crate::api"', 'rename = "api"'].map((mark, at): Row => [`${at === 2 ? 'dead twin: ' : ''}a module in \`#[serde(${mark})]\``, { 'Cargo.toml': '[package]\nname = "store"\n', 'src/lib.rs': `mod api;\n#[derive(Serialize)]\nstruct Q { #[serde(${mark})] a: u8 }\npub fn run() { api::anchor() }\n`, 'src/api.rs': 'pub fn hit() {}\npub fn anchor() {}\n' }, at === 2 ? ['src/api.rs hit'] : []]),
  ...['iota', '1'].map((value, at): Row => [`${at ? 'dead twin: ' : ''}a Go constant beside \`${value}\``, { 'go.mod': 'module x.y/store\n', 'api/api.go': `package api\n\nfunc Anchor() {}\n\nconst (\n\tFirst = ${value}\n\tHit = 7\n)\n`, 'main.go': 'package main\n\nimport "x.y/store/api"\n\nfunc main() { api.Anchor(api.First) }\n' }, at ? ['api/api.go Hit'] : []]),

  // Nothing here takes a module.
  dead(script('a file of the public folder', "import logo from '/vite.svg';\nimport * as more from '/icons/a.png';\nuse(logo, more);\n")),
  ['dead twin: folders of the module-resolver of Babel', { 'babel.config.js': "module.exports = { plugins: [['module-resolver', { root: ['./src'], alias: { '@': './src' } }]] };\n", 'src/shop.ts': text, 'src/anchor.ts': anchor }, ['src/shop.ts hit']],
  ['a CommonJS name that stands twice in its own file', { 'shop.js': 'const hit = () => {};\nexports.hit = hit;\nexports.anchor = 1;\n', 'use.js': "require('./shop').anchor;\n" }, []],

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
    ['a VS Code extension', 'src/extension.ts', ['activate', 'deactivate'], { 'package.json': '{"engines":{"vscode":"^1"}}' }],
    ['a TanStack router', 'src/router.tsx', ['getRouter'], { 'package.json': '{"dependencies":{"@tanstack/react-start":"1"}}' }],
    ['components for MDX in Next', 'mdx-components.tsx', ['useMDXComponents'], { 'package.json': '{"dependencies":{"next":"15"}}' }],
    ['actions of Astro', 'src/actions/index.ts', ['server'], { 'package.json': '{"dependencies":{"astro":"5"}}' }],
    ['a Netlify function', 'netlify/functions/shop.ts', ['config'], { 'netlify.toml': '' }],
    ['a Vercel function', 'api/shop.ts', ['config'], { 'vercel.json': '{}' }],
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

test('a page that nothing imports stays in the note when an import cannot be placed', async () => {
  for (const use of ["import * as all from '@store';\nall[name]();\n", "import all from '@store';\nall[name]();\n", 'import(where);\n']) {
    await using shop = await checkout({ 'page.ts': text, 'use.ts': use });
    const { rows, notes } = await shop.review();
    assert.deepEqual(rows, []);
    assert.match(notes, /Nothing imports [^\n]*page\.ts/, use);
  }
});

test('a review says what removing a declaration also removes', async () => {
  await using shop = await checkout({ 'shop.ts': 'export function anchor() {}\nexport const hit = register(1);\n', 'anchor.ts': anchor });
  const { rows, notes } = await shop.review();
  assert.deepEqual(rows, ['shop.ts hit']);
  assert.match(notes, /Removing the declaration removes that too/);
});

test('a review follows links to their targets', async () => {
  const files = { 'lib/shop.ts': text, 'lib/anchor.ts': anchor };
  for (const [link, target, use, rows] of [
    ['more.ts', 'lib/shop.ts', "import * as s from './more';\ns[name]();\n", []], ['more.ts', 'lib/shop.ts', "import { hit } from './more.ts';\nhit();\n", []],
    ['more', 'lib', "import * as s from './more/shop';\ns[name]();\n", []], ['more', 'lib', "import { hit } from './more/shop';\nhit();\n", []],
    ['more.ts', '../away.ts', "import { a } from './more';\nconst hit = a;\nuse(hit);\n", []],
    ['more.ts', 'lib/anchor.ts', "import * as s from './more';\nuse(s);\n", ['lib/shop.ts hit']],
  ] as const) {
    await using shop = await checkout({ ...files, 'use.ts': use });
    await symlink(target, join(shop.root, link));
    for (const step of ['untracked', 'tracked']) {
      assert.deepEqual((await shop.review()).rows, rows, `${step} ${link} to ${target}: ${use}`);
      shop.git('add', '-A');
    }
  }
}, 60_000);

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
    // One that is there and cannot be searched can hold every name.
    await shop.put({ 'vendor/part/.git': 'broken\n' });
    const broken = await shop.review();
    assert.deepEqual([broken.rows, /Nothing is reported, because Git could not search these places [^\n]*: vendor\/part\./.test(broken.notes)], [[], true]);
  }
});

test('a name in a repository inside of this one or in a source with a NUL byte keeps an export', async () => {
  for (const [use, rows] of [['use(hit);\n', []], ['use(other);\n', ['shop.ts hit']]] as const) {
    await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor, 'gen.ts': `const mark = '\0';\n${use}` });
    assert.deepEqual((await shop.review()).rows, rows, use);
    await rm(join(shop.root, 'gen.ts'));
    await shop.put({ 'part/use.ts': use });
    execFileSync('git', ['init', '-q', '--template='], { cwd: join(shop.root, 'part') });
    assert.deepEqual((await shop.review()).rows, rows, use);
  }
  // Another worktree of this repository only holds copies.
  await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor });
  shop.git('add', '-A');
  shop.git('commit', '-qm', 'one');
  shop.git('worktree', 'add', '-q', 'trees/one');
  assert.deepEqual((await shop.review()).rows, ['shop.ts hit']);
});

test('a review reads more text than one search for declarations', async () => {
  const pads = Object.fromEntries(Array.from({ length: 132 }, (_, i) => [`pads/${i}.ts`, '\n'.repeat(1024 * 1024)]));
  await using shop = await checkout({ ...pads, 'src/shop.ts': text, 'src/anchor.ts': anchor });
  for (const path of [undefined, 'src/shop.ts']) {
    const { rows, notes } = await shop.review(path);
    assert.deepEqual(rows, ['src/shop.ts hit'], notes);
  }
}, 120_000);

test('a review asks Git once about files of any size, and only for names that can still be unused', async () => {
  const large = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`data/${i}.txt`, 'word '.repeat(220_000) + (i === 8 ? 'late' : '')]));
  await using shop = await checkout({ ...large, 'shop.ts': `${text}export const late = 1;\nexport const told = 1;\n`, 'anchor.ts': anchor, 'notes.md': 'told\n' });
  const asked: string[] = [], { execFile } = childProcess;
  const mock = rs.spyOn(childProcess, 'execFile').mockImplementation(((file: string, args: string[], ...rest: unknown[]) => {
    const child = (execFile as (...args: unknown[]) => childProcess.ChildProcess)(file, args, ...rest);
    if (args.includes('grep')) {
      const end = child.stdin!.end.bind(child.stdin) as (input: string) => childProcess.ChildProcess['stdin'];
      child.stdin!.end = ((input: string) => { asked.push(input); return end(input); }) as never;
    }
    return child;
  }) as never);
  syncBuiltinESMExports();
  try {
    const { rows, notes } = await shop.review();
    assert.deepEqual(rows, ['shop.ts hit'], notes);
    // One for the files of the index and one for all of the others.
    assert.equal(asked.length, 2);
    assert.ok(asked.every(pattern => pattern.includes('late') && !pattern.includes('told')), 'the index has ruled this name out');
  } finally {
    mock.mockRestore();
    syncBuiltinESMExports();
  }
});

test('a review that uses up the work budget of the engine does not blame Git', async () => {
  await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor });
  const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
  const mock = rs.spyOn(CodeEngine.prototype, 'unusedExports').mockRejectedValue(new Error('code engine job exceeded its 30 second work budget'));
  try {
    const failure = await Effect.runPromise(Effect.scoped(Effect.flatMap(openStandaloneQueries!({ root: shop.root }),
      queries => Effect.flip(queries.projectCode({ operation: 'dead-code' }))))) as unknown as { diagnostic: { cause: string; retryable: boolean; recovery: string } };
    assert.deepEqual([failure.diagnostic.cause, failure.diagnostic.retryable], ['engine-timeout', true]);
    assert.match(failure.diagnostic.recovery, /^The code engine used up its 30 second work budget/);
    assert.doesNotMatch(failure.diagnostic.recovery, /Git/);
    // T3 has a fixed list of causes, so its answer keeps the one that is on it.
    const worker = createWorker({ workspaceRoot: shop.root, projectId: 'budget' }, createRequire(import.meta.url)(nativeAddon));
    try {
      assert.deepEqual(await worker.query({ worktreePath: null, input: { projectCode: { operation: 'dead-code' } } }), { state: 'unavailable', cause: 'timeout', retryable: true });
    } finally { await worker.close(); }
  } finally { mock.mockRestore(); }
});

test('a slow scan of a large checkout leaves the command line enough time for one file', async () => {
  await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor });
  const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
  // The scan takes longer than all of a question from T3 may.
  const now = Date.now, scan = CodeEngine.prototype.declarationNames;
  let late = 0;
  const clock = rs.spyOn(Date, 'now').mockImplementation(() => now() + late);
  const mock = rs.spyOn(CodeEngine.prototype, 'declarationNames').mockImplementation(function (this: unknown, ...given: unknown[]) { late = 30_000; return scan.apply(this, given); });
  try {
    const answer = await Effect.runPromise(Effect.scoped(Effect.flatMap(openStandaloneQueries!({ root: shop.root }),
      queries => queries.projectCode({ operation: 'dead-code', filePath: 'shop.ts' })))) as unknown as ProjectCodeAnswer;
    assert.deepEqual(answer.nodes.map(row => row.name), ['hit']);
  } finally { mock.mockRestore(); clock.mockRestore(); }
});

test('a review counts the hints that did not fit and says which files hold most of them', async () => {
  // Names this long fill a frame before 200 rows do.
  const functions = (from: string, many: number) => Array.from({ length: many }, (_, at) => `function ${from}${at}_${'x'.repeat(90)}() {}\n`).join('');
  await using shop = await checkout({ 'src/a.ts': functions('a', 30), 'src/b.ts': functions('b', 260), 'src/c.ts': functions('c', 5) });
  /** For each file, how many of its hints are shown and how many the note counts. */
  const counted = ({ rows, notes }: Awaited<ReturnType<typeof shop.review>>) => {
    const [, all, files] = /(\d+) more hints? did not fit in this answer\. To see those of one file, ask with its `filePath`: ([^\n]*)\./.exec(notes) ?? assert.fail(notes);
    const left = new Map([...files!.matchAll(/(\S+) \((\d+)\)/g)].map(([, path, rows]) => [path!, Number(rows)]));
    assert.equal(left.values().reduce((sum, rows) => sum + rows, 0), Number(all));
    assert.deepEqual([...left.values()], [...left.values()].sort((a, b) => b - a));
    return ['a', 'b', 'c'].map(name => rows.filter(row => row.startsWith(`src/${name}.ts `)).length + (left.get(`src/${name}.ts`) ?? 0));
  };
  const few = await shop.review(undefined, 10), full = await shop.review();
  assert.equal(few.rows.length, 10);
  assert.ok(full.rows.length > 10 && full.rows.length < 200, 'the frame has cut this one');
  assert.deepEqual([counted(few), counted(full)], [[30, 260, 5], [30, 260, 5]]);
  const file = await shop.review('src/b.ts');
  assert.match(file.notes, new RegExp(`${260 - file.rows.length} more hints did not fit in this answer\\.`));
  const small = await shop.review('src/c.ts');
  assert.deepEqual([small.rows.length, /did not fit/.test(small.notes)], [5, false]);
});

test('a review says what keeps the exports that nothing uses by name', async () => {
  for (const [files, note] of [
    [{ 'pkg/mod.py': python, 'anchor.py': 'from pkg.mod import anchor\nanchor()\n', 'tools/load.py': "import importlib\nall(importlib.import_module('pkg.' + n))\n" }, /: tools\/load\.py \(1\)\./],
    [{ 'lib/shop.ts': text, 'lib/cart.ts': 'export const one = 1;\nexport const two = 2;\n', 'anchor.ts': "import { anchor } from './lib/shop';\nanchor();\n", 'all.ts': "all(import.meta.glob('./lib/*.ts'));\n", 'one.ts': "import * as shop from './lib/shop';\nall(shop);\n" }, /: all\.ts \(3\)\./],
    [{ 'drizzle.config.ts': "export default { schema: './src/db' };\n", 'src/db/shop.ts': text, 'src/db/anchor.ts': anchor }, /: drizzle\.config\.ts \(1\)\./],
    [{ 'package.json': '{"name":"store","main":"src/shop.ts"}', 'src/shop.ts': text, 'src/anchor.ts': anchor, 'src/more.ts': more, 'src/all.ts': "import * as more from './more';\nall(more);\n", 'src/late.ts': "import { anchor } from './more';\nanchor();\n" }, /Packages offer 1 of them\. These files keep the others: src\/all\.ts \(1\)\./],
    [{ 'pkg/__init__.py': python }, /2 exports [^\n]* Packages offer 2 of them\.$/m],
  ] as const) {
    await using shop = await checkout(files);
    const { rows, notes } = await shop.review();
    assert.deepEqual(rows, []);
    assert.match(notes, /\d exports? without a use by name (?:was|were) kept, because something takes, loads or offers the whole module\./);
    assert.match(notes, note);
  }
  // One that something uses by name needs no reason, and neither does one behind an import that is listed by itself.
  for (const use of ["import * as shop from './shop';\nall(shop);\nimport { hit } from './shop';\nhit();\n", "import * as shop from '@store';\nall(shop);\n"]) {
    await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor, 'use.ts': use });
    const { rows, notes } = await shop.review();
    assert.deepEqual(rows, []);
    assert.doesNotMatch(notes, /without a use by name/);
  }
});

test('a review names the text that leads to a module and the packages whose files anyone can import', async () => {
  for (const [more, file] of [[{ 'page.mdx': "import * as s from './shop'\n" }, 'page.mdx'], [{ 'run.sh': 'node ./shop.js\n' }, 'run.sh']] as const) {
    await using shop = await checkout({ 'shop.ts': text, 'anchor.ts': anchor, ...more });
    const { rows, notes } = await shop.review();
    assert.deepEqual(rows, []);
    assert.match(notes, new RegExp(`1 export without a use by name was kept, [^\\n]*: ${RegExp.escape(file)} \\(1\\)\\.`));
  }
  const open = /imported from outside this checkout, because they are not private and have no `exports`: ([^\n]*)\.$/m;
  const files = { 'src/shop.ts': text, 'src/anchor.ts': anchor };
  for (const [manifests, named] of [
    [{ 'package.json': '{"name":"store"}' }, 'store'], [{ 'package.json': '{"name":"store","main":"./src/anchor.ts"}', 'src/package.json': '{"type":"module"}' }, 'store'],
    [{ 'package.json': '{"name":"store","private":true}' }, undefined], [{ 'package.json': '{"name":"store","exports":"./src/anchor.ts"}' }, undefined],
    [{ 'package.json': '{"name":"store"}', 'src/package.json': '{"private":true}' }, undefined], [{ 'package.json': '{"private":true}' }, undefined], [{}, undefined],
  ] as const) {
    await using shop = await checkout({ ...files, ...manifests });
    const { rows, notes } = await shop.review();
    assert.deepEqual(rows, ['src/shop.ts hit'], notes);
    assert.equal(open.exec(notes)?.[1], named, JSON.stringify(manifests));
  }
  // A private function cannot be imported at all.
  await using shop = await checkout({ 'package.json': '{"name":"store"}', 'src/shop.ts': 'function lone() {}\n' });
  const { rows, notes } = await shop.review();
  assert.deepEqual([rows, open.test(notes)], [['src/shop.ts lone'], false]);
});
