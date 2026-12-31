// Projects in which one import takes the whole module of `hit` without its name, put together from parts: how the code
// uses the module, how it calls it and where it stands. Each comes twice. The second one takes only `anchor`, and there
// `hit` has to be found, because a case that is silent in both proves nothing.
import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { checkout, type Files } from './reviewCheckout.ts';

/** `NAME` stands for the module and `FOLDER` for its folder in what an import says. */
const scripts: Record<string, string> = {
  namespace: "import * as m from 'NAME';\nuse(m[k]);\n", spread: "import * as m from 'NAME';\nuse({ ...m });\n", load: "import('NAME').then(use);\n", require: "use(require('NAME'));\n",
  passed: "export * as kit from 'NAME';\n", template: 'import(`FOLDER/${d}`).then(use);\n', joined: "const from = 'FOLDER';\nuse(require(from + '/' + d));\n", glob: "use(import.meta.glob('FOLDER/*.ts'));\n",
};
/** What an import calls `lib/near.ts`, or the folder of it, and the files that make that so. */
const names: Record<string, readonly [name: string, files: Files]> = {
  relative: ['../lib/near', {}],
  tsconfig: ['@/near', { 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./lib/*"]}}}' }],
  'tsconfig elsewhere': ['store/near', { 'tsconfig.json': '{"extends":"./tools/base.json"}', 'tools/base.json': '{"compilerOptions":{"paths":{"store/*":["../lib/*"]}}}' }],
  vite: ['store/near', { 'vite.config.ts': "export default { resolve: { alias: { store: path.resolve(__dirname, 'lib') } } };\n" }],
  'a list in webpack': ['store/near', { 'webpack.config.js': "module.exports = { resolve: { alias: Object.fromEntries(['store'].map(name => [name, path.resolve('lib')])) } };\n" }],
  'a file beside a script': ['store/near', { 'tools/bundle.mjs': "import names from './paths.mjs';\nbuild({ alias: names });\n", 'tools/paths.mjs': "export default { store: path.resolve('lib') };\n" }],
  'imports of a manifest': ['#lib/near', { 'package.json': '{"private":true,"imports":{"#lib/*":"./lib/*.ts"}}' }],
  package: ['@w/kit/near', { 'lib/package.json': '{"name":"@w/kit","private":true,"exports":{"./*":"./*.ts"}}', 'zoo/package.json': '{"name":"@w/kit","private":true}' }],
};
const python: Record<string, string> = {
  as: 'import PACKAGE.near as m\nall(vars(m))\n', from: 'from PACKAGE import near\nuse(near)\n', member: 'import PACKAGE as c\nuse(c.near)\n', star: 'from PACKAGE.near import *\nglobals()[k]()\n', computed: "import importlib\nuse(importlib.import_module(f'PACKAGE.{n}'))\n",
  variable: "import importlib\nload = importlib.import_module\nuse(load('PACKAGE.' + n))\n", locate: "import pydoc\nuse(pydoc.locate('PACKAGE.%s' % n))\n", helper: "import importlib\ndef load(name): return importlib.import_module(name)\nuse(load(f'PACKAGE.{n}'))\n",
};
const packages: Record<string, readonly [folder: string, name: string, files: Files]> = {
  flat: ['acme/core', 'acme.core', {}], src: ['src/acme/core', 'acme.core', { 'pyproject.toml': '[tool.setuptools.packages.find]\nwhere = ["src"]\n' }], renamed: ['code', 'acme', { 'setup.py': "setup(package_dir={'acme': 'code'})\n" }],
};

/** The files of a project, and those of the same one without the use. */
type Case = readonly [name: string, used: Files, idle: Files];
const cases: readonly Case[] = [
  ...Object.entries(names).flatMap(([where, [name, files]]) => Object.entries(scripts).map(([how, use]): Case => {
    const all = { 'package.json': '{"private":true}', 'lib/near.ts': 'export const anchor = 1;\nexport const hit = 2;\n', 'lib/x.ts': "import { anchor } from './near';\nuse(anchor);\n", ...files };
    return [`${how} by ${where}`, { ...all, 'src/main.ts': use.replace('NAME', name).replace('FOLDER', name.slice(0, name.lastIndexOf('/'))) }, { ...all, 'src/main.ts': `import { anchor } from '${name}';\nuse(anchor);\n` }];
  })),
  ...Object.entries(packages).flatMap(([where, [folder, name, files]]) => Object.entries(python).map(([how, use]): Case => {
    const all = { [`${folder}/__init__.py`]: '', [`${folder}/near.py`]: 'def anchor(): pass\ndef hit(): pass\n', [`${folder}/x.py`]: 'from .near import anchor\nanchor()\n', ...files };
    return [`Python ${how} in ${where}`, { ...all, 'run.py': use.replace('PACKAGE', name) }, { ...all, 'run.py': `from ${name}.near import anchor\nanchor()\n` }];
  })),
];

test('an import that takes a whole module keeps its exports, and the same project without it does not', async () => {
  const wrong: string[] = [], queue = cases.flatMap(([name, used, idle]) => [[name, used, 0], [`${name}, without the use`, idle, 1]] as const);
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let next; (next = queue.pop());) {
      const [name, files, found] = next;
      await using project = await checkout(files);
      const { rows } = await project.review();
      if (rows.filter(row => row.endsWith(' hit')).length !== found || rows.length !== found) wrong.push(`${name}: ${rows.join(', ') || 'nothing'}`);
    }
  }));
  assert.deepEqual(wrong.sort(), [], `${wrong.length} of ${2 * cases.length}`);
}, 60_000);
