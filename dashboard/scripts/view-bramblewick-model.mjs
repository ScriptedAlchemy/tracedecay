#!/usr/bin/env node
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { rspack } from '@rsbuild/core';

const usage = `node dashboard/scripts/view-bramblewick-model.mjs <model|./fixture.ts> [options]
  --list          group available model IDs by category
  --all           render a searchable gallery of all matching models
  MODEL --parts   list every group and mesh before batching
  --search TEXT   filter --list, --parts or --all
  --json          machine-readable --list or --parts
  --wear 0..3     weathering for homes, landmarks and boats

  cottage, forge, glasshouse, library, mill, observatory  --stage 0..3 --verified
  file --path src/index.ts        folder --path docs --files 120
  resident, boat, spirit, tree, atlas, landscape
  --seed N        reproducible variation (default 42)
  --part NAME|ID  isolate a node from --parts
  --size N        square pixels (256..2048, default 960, gallery 480)
  --out DIR       new directory (default unique temporary directory)
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH may select an installed Chromium binary.`;

function number(input, name, low, high) {
  const n = Number(input);
  if (!Number.isInteger(n) || n < low || n > high) {
    throw new Error(`--${name} must be an integer from ${low} to ${high}`);
  }
  return n;
}

async function bundle(fixture) {
  const path = await mkdtemp(join(tmpdir(), 'bramblewick-build-'));
  try {
    const config = {
      mode: 'none',
      devtool: false,
      context: resolve(import.meta.dirname, '..'),
      entry: './stories/bramblewick/viewer.ts',
      output: { path, filename: 'view.js' },
      resolve: { alias: fixture ? { './bramblewickPresets.ts$': fixture } : {} },
      module: {
        rules: [{
          test: /[\\/]squad[\\/]village[\\/].*\.ts$/,
          resolve: { alias: { './models.ts$': resolve(import.meta.dirname, '../stories/bramblewick/previewModels.ts') } },
        }, {
          test: /\.ts$/,
          loader: 'builtin:swc-loader',
          options: { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' } },
        }],
      },
    };
    await new Promise((done, fail) => {
      rspack.rspack(config, (err, stats) => {
        if (err) fail(err);
        else if (stats.hasErrors()) fail(new Error(stats.toString({ all: false, errors: true })));
        else done();
      });
    });
    return await readFile(join(path, 'view.js'), 'utf8');
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

function viewer(js, options, shared = false) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Bramblewick model</title>
<style>
body{margin:0;background:#182b34;color:#f9edd5;font:15px system-ui;text-align:center}
header{padding:14px 10px 0;overflow-wrap:anywhere;font-weight:600}
canvas{display:block;margin:auto;width:min(100vw,64vh);height:auto;touch-action:none;cursor:grab}
canvas:active{cursor:grabbing}nav{display:flex;gap:6px;justify-content:center;flex-wrap:wrap;padding:12px}
input,select,button{background:#264450;border:1px solid #89afa9;color:inherit;font:inherit;padding:6px 12px;border-radius:8px;cursor:pointer}
input,select{min-width:0;max-width:100%;cursor:auto}
section{display:flex;margin:12px auto;max-width:850px;gap:6px;align-items:center;flex-wrap:wrap;padding:0 10px}
input{flex:1 1 130px}select{flex:2 1 200px}output{font-size:13px}
button:disabled{opacity:0.5;cursor:default}
button:hover,button:focus-visible{background:#496774}
</style><header></header><canvas aria-label="Drag to orbit, scroll to zoom"></canvas>
<nav aria-label="Camera views"></nav>Drag to orbit · Scroll to zoom · Double-click a piece to isolate it
<section><input type="search" aria-label="Filter parts" placeholder="Filter parts or IDs">
<select aria-label="Inspect part"></select><button id="parent">Parent</button><button id="reset">Whole model</button><output></output></section>
<script id="options" type="application/json">${JSON.stringify(options).replaceAll('<','\\u003c')}</script>
${shared ? '<script src="../viewer.js"></script>' : '<script>' + js.replaceAll(/<\/script/gi, '<\\/script') + '</script>'}</html>`;
}

async function capture(context, html) {
  const page = await context.newPage();
  const errors = [];
  try {
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.route('**/*', route => route.abort());
    await page.setContent(html);
    const result = await page.evaluate(async () => {
      const { info, frame, close } = await window.viewer;
      if (!frame) return { info };
      try {
        const source = document.querySelector('canvas');
        const size = source.width;
        function image() {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = size;
          const ctx = canvas.getContext('2d');
          const fill = ctx.createLinearGradient(0, 0, 0, size);
          fill.addColorStop(0, '#263f48');
          fill.addColorStop(1, '#14242e');
          ctx.fillStyle = fill;
          ctx.fillRect(0, 0, size, size);
          return ctx;
        }
        const check = document.createElement('canvas');
        check.width = check.height = size;
        const pixels = check.getContext('2d', { willReadFrequently: true });
        const blankViews = [];
        let previewView;
        const hero = image();
        function captureView(name) {
          frame(name);
          pixels.clearRect(0, 0, size, size);
          pixels.drawImage(source, 0, 0);
          const { data } = pixels.getImageData(0, 0, size, size);
          for (let i = 3; i < data.length; i += 4) {
            if (data[i] === 0) continue;
            if (!previewView) {
              previewView = name;
              hero.drawImage(source, 0, 0);
            }
            return;
          }
          blankViews.push(name);
        }
        captureView('Angled');
        const sheet = image();
        const tile = size / 2;
        for (const [index, name] of ['Front', 'Side', 'Back', 'Top'].entries()) {
          captureView(name);
          const x = (index % 2) * tile, y = Math.floor(index / 2) * tile;
          sheet.drawImage(source, x, y, tile, tile);
          sheet.fillStyle = '#f6e6c5';
          sheet.font = 'bold ' + Math.max(11, size / 60) + 'px system-ui';
          sheet.fillText(name, x + tile * 0.05, y + tile * 0.08);
        }
        if (!previewView) captureView('Left');
        if (!previewView) captureView('Bottom');
        if (!previewView) throw new Error('No visible pixels in any view. Check geometry, opacity and face orientation.');
        return {
          info: { ...info, previewView, blankViews },
          preview: hero.canvas.toDataURL(),
          views: sheet.canvas.toDataURL(),
        };
      } finally {
        close();
      }
    });
    if (errors.length) throw new Error(errors.join('\n'));
    return result;
  } catch (error) {
    throw new Error([...new Set([error.message, ...errors])].join('\n'));
  } finally {
    await page.close();
  }
}

function list(items, json, getLine) {
  if (json) return console.log(JSON.stringify(items, null, 2));
  let last;
  for (const item of items) {
    if (item.category !== last) {
      last = item.category;
      console.log('\n' + last);
    }
    console.log('  ' + getLine(item));
  }
  if (!items.length) console.log('No matches.');
}

async function outputDir(out) {
  if (!out) return mkdtemp(join(tmpdir(), 'bramblewick-'));
  const dir = resolve(out);
  await mkdir(dir);
  return dir;
}

async function save(dir, html, { info, preview, views }) {
  const paths = {
    preview: join(dir, 'preview.png'),
    views: join(dir, 'views.png'),
    viewer: join(dir, 'model.html'),
    manifest: join(dir, 'model.json'),
  };
  await writeFile(paths.preview, Buffer.from(preview.split(',')[1], 'base64'));
  await writeFile(paths.views, Buffer.from(views.split(',')[1], 'base64'));
  await writeFile(paths.viewer, html);
  await writeFile(paths.manifest, JSON.stringify(info, null, 2) + '\n');
  const { parts, ...summary } = info;
  const named = [...new Set(parts.map(p => p.name).filter(Boolean))];
  return { ...paths, ...summary, named, partCount: parts.length };
}

function gallery(models) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Bramblewick models</title>
<style>
body{margin:0 auto;padding:24px;max-width:1240px;background:#11232c;color:#faeed4;font:16px system-ui}
h1{margin:0;font-size:clamp(22px,4vw,34px)}h2{margin:30px 0 12px;font-size:18px;color:#ffdca6}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
input,select{border-radius:8px;padding:10px 14px;font:inherit;background:#203843;color:inherit;border:1px solid #658689;max-width:100%}
input{width:260px}input::placeholder,small{color:#bed5d7}div{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(185px,100%),1fr));gap:12px}
a{display:block;background:#203843;color:inherit;text-decoration:none;border-radius:12px;overflow:hidden;padding-bottom:14px}
a:hover,a:focus-visible{outline:2px solid #ffdca6}
img{width:100%;display:block;aspect-ratio:1}strong,small{display:block;padding:0 12px;overflow-wrap:anywhere}
strong{font:600 15px monospace;margin:10px 0 5px}
</style><header><h1>Bramblewick models</h1><select aria-label="Category"><option value="">All categories</option></select><input type="search" aria-label="Find models" placeholder="Search models and parts"></header>
<p>Open a model to orbit or isolate a part. <output></output></p><main></main>
<script>
const models = ${JSON.stringify(models.map(({ id, title, category, named }) => ({ id, title, category, named }))).replaceAll('<','\\u003c')};
const input = document.querySelector('input');
const main = document.querySelector('main');
const categoryFilter = document.querySelector('select');
for (const name of new Set(models.map(m => m.category))) categoryFilter.add(new Option(name, name));
function update() {
  main.replaceChildren();
  let count = 0, last, grid;
  for (const { id, title, category, named } of models) {
    if (categoryFilter.value && category !== categoryFilter.value) continue;
    if (![id, title, category, ...named].join(' ').toLowerCase().includes(input.value.trim().toLowerCase())) continue;
    if (category !== last) {
      const heading = document.createElement('h2');
      heading.textContent = last = category;
      grid = document.createElement('div');
      main.append(heading, grid);
    }
    const link = document.createElement('a');
    link.href = id + '/model.html';
    const image = new Image();
    if (count > 12) image.loading = 'lazy';
    image.alt = '';
    image.src = id + '/preview.png';
    const name = document.createElement('strong'), description = document.createElement('small');
    name.textContent = id;
    description.textContent = title;
    link.append(image, name, description);
    grid.append(link);
    count++;
  }
  document.querySelector('output').textContent = count + ' of ' + models.length + ' shown';
}
categoryFilter.onchange = update;
input.oninput = update;
update();
</script></html>`;
}

async function main() {
  const str = { type: 'string' }, flag = { type: 'boolean' };
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: flag, list: flag, all: flag, parts: flag, json: flag, search: str, verified: flag, wear: str,
      seed: str, stage: str, part: str, path: str, files: str, size: str, out: str,
    },
  });
  if (values.help) return console.log(usage);
  const [model] = positionals;
  const inspect = Boolean(values.parts || (values.list && model));
  const browsing = Boolean(values.all || (values.list && !model));
  if (positionals.length !== (browsing ? 0 : 1)) throw new Error(usage);
  if (values.all && (values.list || inspect)) throw new Error('Use --all on its own or with --search.');
  if (values.part !== undefined && (inspect || browsing)) throw new Error('Use --part with a single model.');
  if (values.search && !browsing && !inspect) throw new Error('Use --search with --parts, --list or --all.');
  const query = values.search?.trim().toLowerCase() ?? '';
  const matches = (...fields) => fields.join(' ').toLowerCase().includes(query);
  let models;
  if (browsing) {
    const { tsImport } = await import('tsx/esm/api');
    const { catalog } = await tsImport('../stories/bramblewick/bramblewickPresets.ts', import.meta.url);
    models = catalog.map(({ category, id, title }) => ({ category, id, title }))
      .filter(({ category, id, title }) => matches(category, id, title));
    if (values.list) return list(models, values.json, m => m.id.padEnd(24) + m.title);
    if (!models.length) throw new Error('No matching models.');
  } else {
    models = [{ id: basename(model) }];
  }
  const fixture = !browsing && /\.(ts|m?js)$/.test(model) ? resolve(model) : undefined;
  const options = {
    seed: number(values.seed ?? 42, 'seed', 0, 0xffffffff),
    stage: number(values.stage ?? 0, 'stage', 0, 3),
    wear: number(values.wear ?? 0, 'wear', 0, 3),
    verified: values.verified ?? false,
    size: number(values.size ?? (values.all ? 480 : 960), 'size', 256, 2048),
    files: number(values.files ?? 120, 'files', 1, Number.MAX_SAFE_INTEGER),
    part: values.part,
    parts: inspect,
  };
  const js = await bundle(fixture);
  const dir = values.all ? await outputDir(values.out) : undefined;
  const results = [];
  let browser, context;
  try {
    for (const [index, item] of models.entries()) {
      // Drivers can retain shader and renderer caches after a page releases
      // its WebGL context. Bound that memory during large gallery exports.
      if (index % 8 === 0) {
        await browser?.close();
        browser = await chromium.launch({
          executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
          args: process.platform === 'darwin' ? ['--use-angle=metal'] : [],
        });
        context = await browser.newContext();
      }
      const { id } = item;
      const path = id.startsWith('folder-') ? id.slice(7) : values.path ?? (id === 'folder' ? 'src' : 'src/index.ts');
      const config = { ...options, model: id, path };
      const html = viewer(js, config);
      const result = await capture(context, html);
      if (inspect) {
        const parts = result.info.parts.filter(p => matches(p.id, p.label, p.type, p.geometry, p.tint));
        return list(parts, values.json, p => p.id.padEnd(16) + p.label + (p.visible ? '' : ' (hidden)'));
      }
      const output = await outputDir(dir ? join(dir, id) : values.out);
      const summary = await save(output, dir ? viewer(js, config, true) : html, result);
      if (!dir) return console.log(JSON.stringify(summary, null, 2));
      results.push({ ...item, ...summary });
    }
  } finally {
    await browser?.close();
  }
  const index = join(dir, 'index.html'), manifest = join(dir, 'catalog.json');
  await writeFile(join(dir, 'viewer.js'), js);
  await writeFile(manifest, JSON.stringify(results, null, 2) + '\n');
  await writeFile(index, gallery(results));
  console.log(JSON.stringify({ index, manifest, count: results.length }, null, 2));
}

main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
