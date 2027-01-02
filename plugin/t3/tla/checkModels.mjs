// Checks every *.tla.ts model, then breaks each one on purpose. A rule that
// survives its fault proves nothing, and neither does an action that never runs.
//
// `<name>.faults.mjs` beside `<name>.tla.ts` lists the faults:
// `export default [{ name, file, find, replace, breaks }]`. `file` is relative
// to the faults file and is the model or a source file it imports. `find` occurs
// there exactly once, and `breaks` names the rule that must then fail. The
// changed text is checked from memory, so the checkout is never written.
//
// A model checks production code, not a description of it. At least one fault
// of every model must change production source that the model imports, and a
// rule must catch it. Production source lies outside the directory of the
// model and outside any test directory. A fault in the text of the model shows
// only that its rule can fail. It has to say what covers the real thing: either
// `outside`, the system other than ours that takes this step, or `provenBy`,
// the test that fails when production gets the step wrong. A plain TLA+ module cannot import
// production code, so a directory with models holds none.
//
// A model and what it imports must use relative imports with an extension.
// Only type imports may name a package.
//
// Run `node plugin/t3/tla/checkModels.mjs [directory or model...]`. Without
// arguments it checks every model of the repository, tracked or new.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, isDeepStrictEqual } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const MODEL = '.tla.ts';
const FAULTS = '.faults.mjs';
const PLAIN = /\.(?:tla|cfg)$/;
const TEST = /(?:^|\/)(?:test|tests|__tests__)\/|\.test\.[cm]?[jt]sx?$/;
const IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Whether a source the model reaches is production code rather than part of the model or its tests. */
const isProduction = (model, path) =>
  dirname(path) !== dirname(model) && basename(path) !== 'package.json' && !path.endsWith(MODEL) &&
  !TEST.test(path.split('\\').join('/'));

/** The model, every file it reaches by relative imports, and the manifests above them. */
function sourcesOf(model) {
  const files = new Map();
  const add = path => {
    if (files.has(path)) return;
    const text = readFileSync(path, 'utf8');
    files.set(path, text);
    if (basename(path) === 'package.json') return;
    for (let directory = dirname(path); directory !== dirname(directory); directory = dirname(directory)) {
      if (isFile(join(directory, 'package.json'))) add(join(directory, 'package.json'));
    }
    for (const [, specifier] of text.matchAll(IMPORT)) {
      const target = resolve(dirname(path), specifier);
      // TypeScript source may be imported by the name of the JavaScript it becomes.
      for (const candidate of [target, target.replace(/\.js$/, '.ts')]) {
        if (isFile(candidate)) add(candidate);
      }
    }
  };
  add(model);
  return files;
}

async function faultsOf(model) {
  const path = model.slice(0, -MODEL.length) + FAULTS;
  if (!isFile(path)) throw new Error(`has no faults file ${basename(path)}`);
  const faults = (await import(pathToFileURL(path))).default;
  if (!Array.isArray(faults) || !faults.length) throw new Error(`${basename(path)} lists no faults`);
  for (const fault of faults) {
    const missing = ['name', 'file', 'find', 'replace', 'breaks'].filter(key => typeof fault?.[key] !== 'string');
    if (missing.length) throw new Error(`a fault in ${basename(path)} lacks ${missing.join(', ')}`);
  }
  return faults;
}

/** What a fault outside production code lacks to say who takes the step it breaks, if anything. */
function unproven(model, { outside, provenBy }) {
  if ((outside === undefined) === (provenBy === undefined))
    return 'changes no production code, so it needs either `outside` or `provenBy`';
  if (outside !== undefined) return typeof outside === 'string' && outside.trim() ? undefined : '`outside` names no system';
  const test = typeof provenBy === 'string' && resolve(dirname(model), provenBy);
  return test && /\.test\.[cm]?[jt]sx?$/.test(test) && isFile(test) ? undefined : `\`provenBy\` names no test file: ${provenBy}`;
}

/** The report of a model that could not be checked at all. */
const broken = why => ({ caught: 0, total: 0, problems: [why] });

// Keep the action arguments, but omit locations in the generated TLA module.
// Print the initial state and only the values that changed on each transition.
function counterexample(violation) {
  if (!violation) return '';
  return violation.trace.map(({ action, label, state }, index, trace) => {
    const previous = trace[index - 1]?.state;
    const changes = Object.entries(state)
      .filter(([key, value]) => !previous || !isDeepStrictEqual(value, previous[key]))
      .map(([key, value]) => `${key}=${inspect(value, { depth: null, breakLength: Infinity })}`);
    const step = label?.replace(/ line \d+, col \d+ to line \d+, col \d+ of module ProgramCode$/, '') ?? action ?? 'initial';
    return `\n       ${index}. ${step}  ${changes.join(', ')}`;
  }).join('');
}

async function verify(model) {
  const { check, compile } = await import('tla');
  const sources = sourcesOf(model);
  const run = async files => check({
    ...await compile({ fileName: model, source: files.get(model), files }),
    workers: 1,
  });
  const report = { states: undefined, caught: 0, total: 0, problems: [] };

  const faults = await faultsOf(model);
  report.total = faults.length;
  const result = await run(sources);
  if (result.status !== 'success') {
    const why = result.violation?.name ?? inspect(result.failure, { depth: 4 });
    report.problems.push(`the model itself fails with ${result.status}: ${why}${counterexample(result.violation)}`);
    return report;
  }
  report.states = result.distinctStates;
  // A variable without a value gives several starting states, which no action has to reach.
  if (result.distinctStates <= 2 || result.depth <= 1) {
    report.problems.push(`explores only ${result.distinctStates} state(s) at depth ${result.depth}, so its actions never ran`);
  }

  const importsProduction = [...sources.keys()].some(path => isProduction(model, path));
  if (!importsProduction) report.problems.push('imports no production code');
  let productionCaught = false;
  for (const fault of faults) {
    const fail = why => report.problems.push(`fault "${fault.name}": ${why}`);
    const file = resolve(dirname(model), fault.file);
    const text = sources.get(file);
    if (text === undefined) {
      fail(`${fault.file} is neither the model nor a file it imports`);
      continue;
    }
    const missing = !isProduction(model, file) && unproven(model, fault);
    if (missing) fail(missing);
    const parts = text.split(fault.find);
    if (parts.length !== 2) {
      fail(`\`find\` occurs ${parts.length - 1} times in ${fault.file}, not exactly once`);
      continue;
    }
    try {
      const changed = await run(new Map(sources).set(file, parts.join(fault.replace)));
      if (changed.status === 'invariant-violation' && changed.violation?.name === fault.breaks) {
        report.caught += 1;
        productionCaught ||= isProduction(model, file);
      } else if (changed.status === 'success') fail(`not caught, ${fault.breaks} still holds`);
      else fail(`expected ${fault.breaks} to fail, got ${changed.status} ${changed.violation?.name ?? ''}${counterexample(changed.violation)}`.trimEnd());
    } catch (error) {
      fail(`the changed model does not run: ${error.message}`);
    }
  }
  if (importsProduction && !productionCaught) report.problems.push('no rule catches a fault in the production code it imports');
  return report;
}

/** Every directory of the repository with a model or a plain TLA+ module, including files not yet committed. */
function modelDirectories() {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    `*${MODEL}`, '*.tla'], { cwd: root, encoding: 'utf8' });
  // A deleted file stays listed until its removal is staged.
  const modules = listed.split('\0').filter(path => path && isFile(join(root, path)));
  return [...new Set(modules.map(path => join(root, dirname(path))))].sort();
}

/**
 * Checks one model at a time in a worker that stays loaded for the next, since loading `tla` costs
 * more than most checks. It needs a thread without added globals, where `tla` can use its prepared runtime.
 */
export function createChecker() {
  let worker, finish;
  const start = () => {
    const started = new Worker(new URL(import.meta.url), { workerData: { checksModels: true } });
    const stopped = why => {
      // An error is followed by an exit, by which time another worker may have taken over.
      if (worker !== started) return;
      worker = undefined;
      finish?.(broken(why));
      finish = undefined;
    };
    started.on('message', report => {
      started.unref();
      finish(report);
      finish = undefined;
    });
    started.on('error', error => stopped(error.message));
    started.on('exit', code => stopped(`the checker stopped with exit code ${code}`));
    return started;
  };
  return model => new Promise(done => {
    if (finish) throw new Error('The checker is already checking a model');
    worker ??= start();
    finish = done;
    worker.ref();
    worker.postMessage(model);
  });
}

/**
 * Prints a verdict for every model in these directories, or for these models, and returns whether all of
 * them hold. A directory may not hold a plain TLA+ module.
 */
export async function checkModels(paths, checkers, print) {
  const models = [];
  const orphans = [];
  const plain = [];
  for (const path of paths) {
    if (path.endsWith(MODEL) && isFile(path)) {
      models.push(path);
      continue;
    }
    const names = readdirSync(path).sort();
    for (const name of names) {
      if (name.endsWith(MODEL)) models.push(join(path, name));
      if (PLAIN.test(name)) plain.push(join(path, name));
      if (name.endsWith(FAULTS) && !names.includes(name.slice(0, -FAULTS.length) + MODEL)) {
        orphans.push(join(path, name));
      }
    }
  }
  const shown = path => relative(process.cwd(), path);
  let failed = orphans.length > 0 || plain.length > 0 || models.length === 0;
  for (const path of orphans) print(`FAIL ${shown(path)}: no model has this name`);
  for (const path of plain) print(`FAIL ${shown(path)}: plain TLA+ cannot import production code, write a ${MODEL} model`);
  if (!models.length) print(`FAIL no ${MODEL} models in ${paths.map(shown).join(', ')}`);

  let next = 0;
  const drain = async check => {
    while (next < models.length) {
      const model = models[next++];
      const { states, caught, total, problems } = await check(model);
      failed ||= problems.length > 0;
      const counts = states === undefined ? '' : ` ${states} states, ${caught}/${total} faults caught`;
      print([`${problems.length ? 'FAIL' : 'ok  '} ${shown(model)}:${counts}`,
        ...problems.map(problem => `       ${problem}`)].join('\n'));
    }
  };
  await Promise.all(checkers.map(drain));
  return !failed;
}

if (!isMainThread && workerData?.checksModels) {
  parentPort.on('message', async model => {
    // Let Node exit if a top-level await never settles and no work remains.
    parentPort.unref();
    const report = await verify(model).catch(error => broken(error.message));
    parentPort.ref();
    parentPort.postMessage(report);
  });
} else if (import.meta.main) {
  const given = process.argv.slice(2).map(path => resolve(path));
  const checkers = Array.from({ length: availableParallelism() }, createChecker);
  process.exitCode = await checkModels(given.length ? given : modelDirectories(), checkers, console.log) ? 0 : 1;
}
