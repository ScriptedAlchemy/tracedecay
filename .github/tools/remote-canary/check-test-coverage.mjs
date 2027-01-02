#!/usr/bin/env node
// Fails when a plugin test runs in no CI job and has no written reason.
// A benchmark also needs a job, or nobody notices when it breaks.
// A test counts as run when a workflow, action or script under .github names it,
// directly, by glob, or through a tests/*.txt list that one of them names.
import { existsSync, globSync, readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';

const cwd = resolve(process.argv[2] ?? '.');
const read = path => readFileSync(resolve(cwd, path), 'utf8');
const find = pattern => globSync(pattern, { cwd }).map(path => path.replaceAll('\\', '/')).sort();
const lines = path => read(path).split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith('#'));

const tools = '.github/tools/remote-canary';
const exemptions = `${tools}/tests/exempt.txt`;
const commands = ['.github/workflows/*.yml', '.github/actions/**/*.yml', `${tools}/*.sh`, `${tools}/*.mjs`, 'scripts/bench-*.py']
  .flatMap(find).filter(path => !path.endsWith('/check-test-coverage.mjs'))
  .flatMap(lines).join('\n');
const discovered = 'plugin/t3/test/*/*.test.ts';
const tests = find('plugin/t3/test/**/*.test.{mjs,ts}');
const problems = [];
if (!tests.length) problems.push('Found no plugin test files.');

const listed = [];
for (const list of find(`${tools}/tests/*.txt`)) {
  // slow-first.txt only orders files that another list runs.
  if (list === exemptions || list.endsWith('/slow-first.txt')) continue;
  if (commands.includes(list)) listed.push(...lines(list));
  else problems.push(`${list} is run by no workflow.`);
}
for (const path of listed) {
  if (!existsSync(resolve(cwd, path))) problems.push(`A test list names ${path}, which does not exist.`);
}
const patterns = [...commands.match(/plugin\/t3\/test\/[^\s'"]+\.test\.(?:mjs|ts)/g) ?? [], ...listed];

const exempt = new Map(lines(exemptions).map(line => {
  const [path, ...reason] = line.trim().split(/\s+/);
  return [path, reason.join(' ')];
}));
for (const [path, reason] of exempt) {
  if (!tests.includes(path)) problems.push(`The exemption for ${path} names no test.`);
  if (!reason) problems.push(`The exemption for ${path} gives no reason.`);
}
for (const test of tests) {
  if (!matchesGlob(test, discovered)) problems.push(`${test} falls outside Rstest discovery. Use ${discovered}.`);
  const runs = patterns.some(pattern => matchesGlob(test, pattern));
  if (!runs && !exempt.has(test))
    problems.push(`${test} runs in no CI job. Add it to a list in ${tools}/tests, or to exempt.txt with a reason.`);
  if (runs && exempt.has(test)) problems.push(`${test} runs in CI. Remove its exemption.`);
}

const benchmarks = find('plugin/t3/test/**/*.bench.ts');
for (const benchmark of benchmarks) {
  if (!commands.includes(benchmark)) problems.push(`${benchmark} runs in no job. Schedule it in long-run.yml, or keep it outside the tests.`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`CI runs ${tests.length - exempt.size} of ${tests.length} plugin tests. ${exempt.size} are exempt:`);
for (const [path, reason] of exempt) console.log(`  ${path}: ${reason}`);
