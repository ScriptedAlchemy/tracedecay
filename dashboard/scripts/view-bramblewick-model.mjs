#!/usr/bin/env node
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import { rspack } from '@rsbuild/core';

const usage = `node dashboard/scripts/view-bramblewick-model.mjs <model|./fixture.ts> [options]
  cottage, forge, glasshouse, library, mill, observatory  --stage 0..3 --verified
  file --path src/index.ts        folder --path docs --files 120
  resident, boat, spirit, tree, atlas, landscape
  --seed N        reproducible variation (default 42)
  --part NAME|ID  isolate a node listed in model.json
  --size N        square preview pixels (256..2048, default 960)
  --out DIR       new directory (default unique temporary directory)`;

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

function viewer(js, options) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Bramblewick model</title>
<style>
body{margin:0;background:#182b34;color:#f9edd5;font:15px system-ui;text-align:center}
header{padding:14px 10px 0;overflow-wrap:anywhere;font-weight:600}
canvas{display:block;margin:auto;width:min(100vw,75vh);height:auto;touch-action:none;cursor:grab}
canvas:active{cursor:grabbing}nav{display:flex;gap:6px;justify-content:center;flex-wrap:wrap;padding:12px}
button{background:#264450;border:1px solid #89afa9;color:inherit;font:inherit;padding:6px 12px;border-radius:8px;cursor:pointer}
button:hover,button:focus-visible{background:#496774}
</style><header></header><canvas aria-label="Drag to orbit, scroll to zoom"></canvas>
<nav aria-label="Camera views"></nav>Drag to orbit · Scroll to zoom
<script id="options" type="application/json">${JSON.stringify(options).replaceAll('<','\\u003c')}</script>
<script>${js.replaceAll(/<\/script/gi,'<\\/script')}</script></html>`;
}

async function capture(html) {
  const browser = await chromium.launch({ args: process.platform === 'darwin' ? ['--use-angle=metal'] : [] });
  const errors = [];
  try {
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.route('**/*', route => route.abort());
    await page.setContent(html);
    const result = await page.evaluate(async () => {
      const { info, frame } = await window.viewer;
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
      if (!previewView) throw new Error('No visible pixels in any view. Check geometry, opacity and face orientation.');
      return {
        info: { ...info, previewView, blankViews },
        preview: hero.canvas.toDataURL(),
        views: sheet.canvas.toDataURL(),
      };
    });
    if (errors.length) throw new Error(errors.join('\n'));
    return result;
  } catch (error) {
    throw new Error([...new Set([error.message, ...errors])].join('\n'));
  } finally {
    await browser.close();
  }
}

async function main() {
  const str = { type: 'string' }, flag = { type: 'boolean' };
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: flag, list: flag, verified: flag,
      seed: str, stage: str, part: str, path: str, files: str, size: str, out: str,
    },
  });
  if (values.help || values.list) return console.log(usage);
  if (positionals.length !== 1) throw new Error(usage);
  const [model] = positionals;
  const fixture = /\.(ts|m?js)$/.test(model) ? resolve(model) : undefined;
  const options = {
    model: basename(model),
    seed: number(values.seed ?? 42, 'seed', 0, 0xffffffff),
    stage: number(values.stage ?? 0, 'stage', 0, 3),
    verified: values.verified ?? false,
    size: number(values.size ?? 960, 'size', 256, 2048),
    path: values.path ?? (model === 'folder' ? 'src' : 'src/index.ts'),
    files: number(values.files ?? 120, 'files', 1, Number.MAX_SAFE_INTEGER),
    part: values.part,
  };
  const html = viewer(await bundle(fixture), options);
  const { info, preview, views } = await capture(html);
  const dir = values.out ? resolve(values.out) : await mkdtemp(join(tmpdir(), 'bramblewick-'));
  if (values.out) await mkdir(dir);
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
  console.log(JSON.stringify({ ...paths, ...summary, named }, null, 2));
}

main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
