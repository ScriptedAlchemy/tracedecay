import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from '@rstest/core';
import * as Schema from 'effect/Schema';
import { createReader } from '../../engine.mjs';
import { ProjectCodeQuery, ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { label } from '../callRemoval.ts';
import { nativeAddon } from '../engineResources.mjs';

async function callers(t: TestContext, sources: Record<string, string>, filePath: string, padding: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-name-uses-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: root, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  git('init', '-q', '--template=');
  const files = { ...sources };
  for (let i = 0; i < padding; i++) files[`pad/pad${i}.ts`] = `export function idle${i}() {}\n`;
  for (const [path, source] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  }
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  const reader = createReader({ workspaceRoot: root, projectId: 'name-uses' }, nativeAddon);
  try {
    const projectCode = Schema.decodeUnknownSync(ProjectCodeQuery)({ operation: 'callers', symbol: { name: 'greet', filePath } });
    const answer = Schema.decodeUnknownSync(ProjectCodeQueryResult)(await reader.query(null, { projectCode }));
    assert.equal(answer.selection.state, 'matched');
    const byId = new Map(answer.nodes.map(node => [node.id, label(node)]));
    return answer.edges.filter(edge => edge.kind === 'calls').map(edge => [byId.get(edge.source), byId.get(edge.target)]);
  } finally {
    await reader.close();
  }
}

const greet = 'export function greet() { return 1; }\n';
const rename = "export { greet as hello } from './defs';\n";
const user = (name: string, module: string) => `import { ${name} } from '${module}';\nexport function user() { return ${name}(); }\n`;
const script = (files: Record<string, string>) => ({ ...files, 'src/defs.ts': greet });

const cases = [
  { name: 'one renamed export', files: script({ 'src/one.ts': rename, 'src/use.ts': user('hello', './one') }) },
  { name: 'two renamed exports', files: script({ 'src/one.ts': rename,
    'src/two.ts': "export { hello as howdy } from './one';\n", 'src/use.ts': user('howdy', './two') }) },
  { name: 'a renamed export followed by an imported binding export', files: script({ 'src/one.ts': rename,
    'src/two.ts': "import { hello } from './one';\nexport { hello };\n", 'src/use.ts': user('hello', './two') }) },
  { name: 'a renamed export followed by a star export', files: script({ 'src/one.ts': rename,
    'src/two.ts': "export * from './one';\n", 'src/use.ts': user('hello', './two') }) },
  { name: 'an import alias exported under its local name', files: script({
    'src/one.ts': "import { greet as hello } from './defs';\nexport { hello };\n", 'src/use.ts': user('hello', './one') }) },
  { name: 'a default export renamed in an index file', files: {
    'src/defs.ts': 'export default function greet() { return 1; }\n',
    'src/button/index.ts': "export { default as Button } from '../defs';\n", 'src/use.ts': user('Button', './button'),
  } },
  { name: 'a default export passed on by an index file', files: {
    'src/defs.ts': 'export default function greet() { return 1; }\n',
    'src/button/index.ts': "export { default } from '../defs';\n",
    'src/use.ts': "import anything from './button';\nexport function user() { return anything(); }\n",
  } },
  { name: 'a default export of an index file', files: {
    'src/button/index.ts': 'export default function greet() { return 1; }\n',
    'src/use.ts': "import anything from './button';\nexport function user() { return anything(); }\n",
  }, definition: 'src/button/index.ts' },
  { name: 'a renamed export after an unfinished one in a comment', files: script({
    'src/one.ts': '// export { unused\n' + rename, 'src/use.ts': user('hello', './one') }) },
  { name: 'renamed exports in a cycle', files: script({
    'src/one.ts': rename + "export { howdy as helloAgain } from './two';\n",
    'src/two.ts': "export { hello as howdy } from './one';\n", 'src/use.ts': user('helloAgain', './one'),
  }) },
  { name: 'a comment in front of a module', files: script({
    'src/use.ts': "import { greet } from /* the only one */ './defs';\nexport function user() { return greet(); }\n" }) },
  { name: 'a comment in a list of renamed exports', files: script({
    'src/one.ts': "export {\n  // The short one.\n  greet as hello,\n} from './defs';\n", 'src/use.ts': user('hello', './one') }) },
  { name: 'a list of exports over several lines', files: {
    'src/defs.js': 'function greet() { return 1; }\nmodule.exports = {\n  greet,\n};\n',
    'src/use.js': "const { greet } = require('./defs');\nfunction user() { return greet(); }\n",
  }, definition: 'src/defs.js', caller: 'src/use.js' },
  { name: 'a component that an import names with its ending', files: {
    'src/defs.svelte': '<script context="module">\nexport function greet() { return 1; }\n</script>\n',
    'src/use.ts': user('greet', './defs.svelte'),
  }, definition: 'src/defs.svelte' },
  { name: 'two Python import aliases', files: {
    'p/__init__.py': '', 'p/defs.py': 'def greet():\n    return 1\n', 'p/one.py': 'from p.defs import greet as hello\n',
    'p/two.py': 'from p.one import hello as howdy\n', 'p/use.py': 'from p.two import howdy\n\ndef user():\n    return howdy()\n',
  }, definition: 'p/defs.py', caller: 'p/use.py' },
  { name: 'two Rust re-export aliases', files: {
    'Cargo.toml': '[package]\nname = "fixture"\nversion = "0.1.0"\n',
    'src/lib.rs': 'pub mod defs;\npub mod one;\npub mod two;\npub mod user;\n',
    'src/defs.rs': 'pub fn greet() -> i32 { 1 }\n', 'src/one.rs': 'pub use crate::defs::greet as hello;\n',
    'src/two.rs': 'pub use crate::one::hello as howdy;\n', 'src/user.rs': 'use crate::two::howdy;\npub fn user() -> i32 { howdy() }\n',
  }, definition: 'src/defs.rs', caller: null },
];

for (const { name, files, definition = 'src/defs.ts', caller = 'src/use.ts' } of cases) {
  test(`unrelated files preserve callers through ${name}`, async t => {
    const standalone = await callers(t, files, definition, 0);
    if (caller) assert.deepEqual(standalone, [[`${caller}:user`, `${definition}:greet`]]);
    assert.deepEqual(await callers(t, files, definition, 70), standalone);
  });
}
