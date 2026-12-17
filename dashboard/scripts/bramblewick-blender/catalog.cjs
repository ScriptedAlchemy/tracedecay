const { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } = require('node:fs/promises');
const { homedir, tmpdir } = require('node:os');
const { basename, join, resolve } = require('node:path');
const { parseArgs } = require('node:util');
const { chromium } = require('@playwright/test');
const { rspack } = require('@rsbuild/core');
const { exportCollection, previews } = require('./collection.cjs');

const dashboard = resolve(__dirname, '../..');
const jobsSetting = process.env.BRAMBLEWICK_JOBS_DIR ?? '~/.local/share/bramblewick-blender/jobs';
const jobs = resolve(jobsSetting === '~' || jobsSetting.startsWith('~/')
  ? join(homedir(), jobsSetting.slice(1))
  : jobsSetting);
const usage = `node scripts/bramblewick-blender/catalog.cjs list
node scripts/bramblewick-blender/catalog.cjs collection NEW_DIRECTORY
node scripts/bramblewick-blender/catalog.cjs previews COLLECTION_DIRECTORY
node scripts/bramblewick-blender/catalog.cjs MODEL JOB [SEED] [PART] [options]
node scripts/bramblewick-blender/catalog.cjs crossing JOB [SEED]
node scripts/bramblewick-blender/catalog.cjs verify JOB
  --stage 0..3  --wear 0..3  --verified  --path PATH  --files N
  BRAMBLEWICK_JOBS_DIR overrides the local jobs directory.`;

function integer(value, name, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return number;
}

function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      stage: { type: 'string' },
      wear: { type: 'string' },
      verified: { type: 'boolean' },
      path: { type: 'string' },
      files: { type: 'string' },
    },
  });
  const [model, job, seed = '42', part, ...rest] = positionals;
  if (values.help) return { model: 'help' };
  const flags = Object.keys(values).length > 0;
  if (model === 'collection' || model === 'previews') {
    if (positionals.length !== 2 || !job || flags) throw new Error(usage);
    return { model, dir: resolve(job) };
  }
  if (model === 'list') {
    if (job !== undefined || flags) throw new Error(usage);
    return { model };
  }
  if (!model || !job || !/^[a-zA-Z0-9_-]{1,64}$/.test(job) || rest.length) throw new Error(usage);
  const dir = join(jobs, job);
  if (model === 'verify') {
    if (positionals.length !== 2 || flags) throw new Error(usage);
    return { model, dir };
  }
  const seedNumber = integer(seed, 'SEED', 0, 0xffffffff);
  if (model === 'crossing') {
    if (part !== undefined || flags) throw new Error(usage);
    return { model, dir, options: { model, seed: seedNumber } };
  }
  return {
    model, dir,
    options: {
      model, seed: seedNumber, part,
      stage: integer(values.stage ?? '0', '--stage', 0, 3),
      wear: integer(values.wear ?? '0', '--wear', 0, 3),
      verified: values.verified ?? false,
      path: values.path ?? 'src/index.ts',
      files: integer(values.files ?? '42', '--files', 1, Number.MAX_SAFE_INTEGER),
    },
  };
}

async function bundle(editable) {
  const path = await mkdtemp(join(tmpdir(), 'bramblewick-export-'));
  try {
    await new Promise((done, fail) => {
      rspack.rspack({
        mode: 'none',
        devtool: false,
        context: dashboard,
        entry: './scripts/bramblewick-blender/scene.ts',
        output: { path, filename: 'scene.js' },
        module: {
          rules: [
            ...(editable ? [{
              test: /[\\/]squad[\\/]village[\\/].*\.ts$/,
              resolve: { alias: { './models.ts$': join(__dirname, 'editableModels.ts') } },
            }] : []),
            {
              test: /\.ts$/,
              loader: 'builtin:swc-loader',
              options: { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } },
            },
          ],
        },
      }, (error, stats) => {
        if (error) fail(error);
        else if (stats.hasErrors()) fail(new Error(stats.toString({ all: false, errors: true })));
        else done();
      });
    });
    return await readFile(join(path, 'scene.js'), 'utf8');
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

async function readModel(dir) {
  const source = join(await realpath(jobs), basename(dir), 'model.glb');
  if (await realpath(source) !== source) throw new Error('The job must contain a local model.glb');
  return await readFile(source);
}

async function writeReport(dir, result) {
  const temp = await mkdtemp(join(dir, '.three-'));
  try {
    const output = join(temp, 'three.json');
    await writeFile(output, JSON.stringify(result, null, 2) + '\n');
    await rename(output, join(dir, 'three.json'));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  const { model, dir, options } = parse(process.argv.slice(2));
  if (model === 'help') return usage;

  const glb = model === 'verify' ? await readModel(dir) : undefined;
  const js = await bundle(model !== 'crossing');
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.abort());
    await page.addScriptTag({ content: js });

    if (model === 'list') return await page.evaluate(() => window.bramblewick.models);
    if (model === 'previews') {
      return await previews(dir, bytes => page.evaluate(input => window.bramblewick.thumbnail(input), bytes));
    }
    if (model === 'collection') {
      const entries = await page.evaluate(() => window.bramblewick.models);
      return await exportCollection(dir, entries, async input => {
        const bytes = await page.evaluate(async options => (await window.bramblewick.prepare(options)).bytes, input);
        return Buffer.from(bytes, 'base64');
      });
    }

    if (model === 'verify') {
      const result = await page.evaluate(bytes => window.bramblewick.verify(bytes), glb.toString('base64'));
      await writeReport(dir, result);
      const { meshes, triangles, bounds } = result;
      return { dir, meshes, triangles, bounds };
    }

    const { bytes, ...record } = await page.evaluate(input => window.bramblewick.prepare(input), options);
    await mkdir(jobs, { recursive: true });
    await mkdir(dir);
    try {
      await writeFile(join(dir, 'source.json'), JSON.stringify({ ...record, checkout: dashboard }, null, 2) + '\n');
      await writeFile(join(dir, 'model.glb'), Buffer.from(bytes, 'base64'));
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return { dir, model, parts: record.parts?.length, frames: record.frames?.length };
  } finally {
    await browser.close();
  }
}

main().then(result => console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2))).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
