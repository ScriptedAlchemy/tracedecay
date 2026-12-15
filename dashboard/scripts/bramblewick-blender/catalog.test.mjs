import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = join(import.meta.dirname, 'catalog.cjs');
const cwd = resolve(import.meta.dirname, '../..');

async function inScratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bw-author-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    dir,
    async catalog(...args) {
      const { stdout } = await run(process.execPath, [cli, ...args], {
        cwd,
        env: { ...process.env, BRAMBLEWICK_JOBS_DIR: dir },
      });
      return JSON.parse(stdout);
    },
  };
}

async function json(dir, file) {
  return JSON.parse(await readFile(join(dir, file), 'utf8'));
}

test('list discovers the production model categories and unique IDs', async t => {
  const { catalog } = await inScratch(t);
  const entries = await catalog('list');
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
  const categories = new Map(entries.map(entry => [entry.id, entry.category]));
  for (const [id, category] of [
    ['operation-await', 'Function rooms'], ['operation-call', 'Function rooms'],
    ['mill', 'Homes'], ['landmark-library', 'Landmarks'], ['folder', 'Repository'],
    ['rabbit', 'Residents'], ['operator-walking', 'Operator actions'], ['stations', 'Work yards'],
    ['boat-repair', 'Harbor'], ['request-lantern', 'Signals and deliveries'], ['district', 'Landscape'],
    ['boat-steamer', 'Fleet'], ['spring-workshop', 'Spring street'],
  ]) {
    assert.equal(categories.get(id), category, id);
  }
});

test('export and verify editable rabbit parts, including a nested mesh isolated by ID', async t => {
  const { catalog } = await inScratch(t);
  const whole = await catalog('rabbit', 'bw-author-rabbit', '42');
  const source = await json(whole.dir, 'source.json');
  assert.equal(source.seed, 42);
  const signal = source.parts.find(part => part.name === 'signal');
  assert.equal(signal.visible, false);

  const full = await catalog('verify', 'bw-author-rabbit');
  const visible = await json(whole.dir, 'three.json');
  assert.ok(full.meshes > 1 && full.triangles > full.meshes);
  assert.equal(visible.parts.some(part => part.id === signal.id), false);
  const ears = visible.parts.find(part => part.name === 'ears');
  assert.equal(ears.parent, 'head');
  const tip = visible.parts.find(part => part.id === '0/1/1/0/0');
  assert.equal(tip.parent, 'ear');
  assert.match(tip.color, /^[a-f0-9]{6}$/);

  const isolated = await catalog('rabbit', 'bw-author-ear', '42', tip.id);
  const geometry = await catalog('verify', 'bw-author-ear');
  const single = await json(isolated.dir, 'three.json');
  assert.equal(geometry.meshes, 1);
  assert.ok(geometry.triangles > 0 && geometry.triangles < full.triangles);
  assert.deepEqual(single.parts.map(part => part.id), [tip.id]);
  assert.deepEqual(single.parts[0].bounds, tip.bounds);
  assert.deepEqual(single.parts[0].location, tip.location);
  assert.deepEqual(single.parts[0].quaternion, tip.quaternion);
  assert.equal(single.parts[0].color, tip.color);
  assert.ok(single.bounds.every(Number.isFinite));
  await assert.rejects(catalog('rabbit', 'bw-author-ambiguous', '42', 'ear'), /matched 2 objects/);
});

test('apply building and repository options to real exported geometry', async t => {
  const { catalog } = await inScratch(t);
  const mill = await catalog('mill', 'bw-author-proof', '43', 'proof-lamp', '--stage', '2', '--wear', '1', '--verified');
  const source = await json(mill.dir, 'source.json');
  assert.deepEqual([source.seed, source.stage, source.wear, source.verified], [43, 2, 1, true]);
  const result = await catalog('verify', 'bw-author-proof');
  const lamp = await json(mill.dir, 'three.json');
  const proof = lamp.parts.find(part => part.name === 'proof-lamp');
  assert.ok(proof && result.meshes > 0);
  assert.ok(lamp.parts.every(part => part.id === proof.id || part.id.startsWith(proof.id + '/')));

  assert.equal(lamp.parts.find(part => part.name === 'proof-light')?.color, 'c1fff0');

  const folder = await catalog('folder', 'bw-author-folder', '18', '--path', 'docs/guide', '--files', '125');
  const record = await json(folder.dir, 'source.json');
  assert.deepEqual([record.path, record.files], ['docs/guide', 125]);
  const large = await catalog('verify', 'bw-author-folder');
  await catalog('folder', 'bw-author-shed', '18', '--path', 'docs/guide', '--files', '1');
  const shed = await catalog('verify', 'bw-author-shed');
  assert.ok(large.triangles > shed.triangles && shed.triangles > 0);
});

test('export the production crossing and sample both the outbound and return passage', async t => {
  const { catalog } = await inScratch(t);
  const result = await catalog('crossing', 'bw-author-crossing', '17');
  const { seed, frames, points, crossing } = await json(result.dir, 'source.json');
  assert.equal(seed, 17);
  assert.ok(frames.length > 100 && points.length > 100);
  assert.deepEqual(frames[0], frames.at(-1));
  assert.ok(frames[0][2] > crossing);
  assert.ok(frames[Math.floor(frames.length / 2)][2] < crossing);
  assert.ok(points.every(point => point.every(Number.isFinite)));
  const geometry = await catalog('verify', 'bw-author-crossing');
  assert.equal(geometry.meshes, 2);
  assert.ok(geometry.triangles > 0);
});

test('reject invalid input and preserve an existing export when retried', async t => {
  const { catalog, dir } = await inScratch(t);
  await assert.rejects(catalog('rabbit', '../escape'), /MODEL JOB/);
  await assert.rejects(catalog('rabbit', 'bw-author-bad', '--', '-1'), /SEED must be/);
  await assert.rejects(catalog('mill', 'bw-author-bad', '--stage', '4'), /--stage must be/);
  await assert.rejects(catalog('boat', 'bw-author-bad', '--wear', '4'), /--wear must be/);
  await assert.rejects(catalog('folder', 'bw-author-bad', '--files', '0'), /--files must be/);
  await assert.rejects(catalog('rabbit', 'bw-author-bad', '42', 'missing'), /matched 0 objects/);
  assert.deepEqual(await readdir(dir), []);
  const { dir: job } = await catalog('rabbit', 'bw-author-rabbit', '42', 'ears');
  const original = await readFile(join(job, 'model.glb'));
  await assert.rejects(catalog('rabbit', 'bw-author-rabbit', '43', 'ears'), /EEXIST/);
  assert.deepEqual(await readFile(join(job, 'model.glb')), original);
});
