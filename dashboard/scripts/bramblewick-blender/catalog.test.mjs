import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { exportCollection, writeJob } from './collection.cjs';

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
    ['operation-await', 'Operation benches'], ['operation-call', 'Operation benches'],
    ['mill', 'Resident buildings'], ['gate-package', 'Neighbourhood gates'],
    ['rabbit', 'Residents'], ['operator-walking', 'Operator actions'], ['stations', 'Work yards'],
    ['boat-repair', 'Boats'], ['building-facades', 'Building facades'],
    ['boat-steamer', 'Boats'], ['spring-workshop', 'Landmarks'], ['traveller', 'Operator actions'],
    ['spring-promenade', 'Roads and paving'], ['function-workshop', 'Interiors'], ['spring-bridge', 'Bridges'],
    ['hanging-sign', 'Signs'], ['import-both', 'Arrows'], ['standpipe', 'Pipes'], ['conduit', 'Pipes'],
  ]) {
    assert.equal(categories.get(id), category, id);
  }
  // The game mounts neither these homes nor the retired district and folder houses.
  for (const id of ['folder', 'folder-src', 'observatory', 'glasshouse', 'landmark-library', 'courier', 'tree', 'request-lantern', 'spring-fox'])
    assert.equal(categories.has(id), false, id);
});

test('the artist library separates façades from paving and keeps alternate preset names searchable', async t => {
  const { catalog, dir } = await inScratch(t);
  const library = join(dir, 'library');
  await catalog('collection', library);
  const { assets } = await json(library, 'collection.json');
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const kit = assets.find(asset => asset.source === 'streets.glb.gz');
  assert.equal(kit.category, 'Building facades');
  assert.ok(kit.roots.includes('mill'));
  assert.equal(byId.get('spring-promenade').category, 'Roads and paving');
  assert.match(byId.get('mill').title, /Watermill/);
  assert.ok(byId.get('rabbit').aliases.includes('Residents/resident'));
  assert.ok(byId.get('operator-composing').aliases.includes('Operator actions/traveller-writing'));
  assert.equal(byId.has('traveller-writing'), false);
  assert.notEqual(byId.get('import-in').sha256, byId.get('import-out').sha256);
  const other = join(dir, 'repeat');
  await catalog('collection', other);
  assert.deepEqual((await json(other, 'collection.json')).assets, assets);
});

test('the artist library refuses a packed bundle without the street façades', async t => {
  const { dir } = await inScratch(t);
  const packed = join(dir, 'packed');
  await mkdir(packed);
  for (const name of ['garden', 'house', 'workshop']) {
    await writeFile(join(packed, name + '.glb.gz'), gzipSync(Buffer.from('glTF')));
  }
  const library = join(dir, 'library');
  const generate = async () => assert.fail('exported a preset from an incomplete bundle');
  await assert.rejects(exportCollection(library, [{ id: 'rabbit', category: 'Residents', title: 'Rabbit' }], generate, packed),
    /Missing streets\.glb\.gz/);
  await assert.rejects(readdir(library), { code: 'ENOENT' });
});

test('a job appears under its name only when every file is written', async t => {
  const { dir } = await inScratch(t);
  const job = join(dir, 'jobs', 'rabbit');
  const listed = async () => (await readdir(join(dir, 'jobs'))).filter(name => /^[A-Za-z0-9_-]{1,64}$/.test(name));
  const during = [];
  await writeJob(job, { 'source.json': '{}', 'model.glb': (async function* () {
    yield 'first half';
    during.push(...await listed());
    yield ', second half';
  })() });
  assert.deepEqual(during, []);
  assert.equal(await readFile(join(job, 'model.glb'), 'utf8'), 'first half, second half');

  await assert.rejects(writeJob(job, { 'model.glb': 'another' }), { code: 'EEXIST' });
  await assert.rejects(writeJob(join(dir, 'jobs', 'fox'), { 'model.glb': (async function* () { throw new Error('stopped'); })() }), /stopped/);
  assert.equal(await readFile(join(job, 'model.glb'), 'utf8'), 'first half, second half');
  assert.deepEqual(await readdir(join(dir, 'jobs')), ['rabbit']);
});

test('a failed preset leaves the collection destination available for a retry', async t => {
  const { dir } = await inScratch(t);
  const library = join(dir, 'library');
  const entries = [
    { id: 'rabbit', category: 'Residents', title: 'Rabbit' },
    { id: 'resident', category: 'Residents', title: 'Resident' },
  ];
  const model = Buffer.alloc(48);
  model.write('glTF');
  model.writeUInt32LE(2, 4);
  model.writeUInt32LE(model.length, 8);
  model.writeUInt32LE(28, 12);
  model.write('JSON{"asset":{"version":"2.0"}} ', 16);

  const failure = new Error('Preset generation failed');
  await assert.rejects(exportCollection(library, entries, async ({ model: id }) => {
    if (id === 'resident') throw failure;
    return model;
  }), error => error === failure);
  await assert.rejects(readdir(library), { code: 'ENOENT' });

  await exportCollection(library, entries, async () => model);
  const manifest = await readFile(join(library, 'collection.json'));
  const rabbit = JSON.parse(manifest).assets.find(asset => asset.id === 'rabbit');
  assert.deepEqual(rabbit.aliases, ['Residents/resident']);
  await assert.rejects(exportCollection(library, entries, async () => assert.fail('overwrote the library')),
    { code: 'EEXIST' });
  assert.deepEqual(await readFile(join(library, 'collection.json')), manifest);
  assert.deepEqual(await readFile(join(library, rabbit.path)), model);

  const existing = join(dir, 'existing');
  await mkdir(existing);
  await assert.rejects(exportCollection(existing, entries, async () => assert.fail('overwrote an existing directory')),
    { code: 'EEXIST' });
  assert.deepEqual(await readdir(existing), []);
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
  const tip = visible.parts.find(part => part.name === 'ear-shell-left');
  assert.equal(tip.parent, 'ear');
  assert.match(tip.color, /^[a-f0-9]{6}$/);

  const isolated = await catalog('rabbit', 'bw-author-ear', '42', tip.id);
  const geometry = await catalog('verify', 'bw-author-ear');
  const single = await json(isolated.dir, 'three.json');
  assert.equal(geometry.meshes, 1);
  assert.ok(geometry.triangles > 0 && geometry.triangles < full.triangles);
  assert.deepEqual(single.parts.filter(part => !part.pivotOnly).map(part => part.id), [tip.id]);
  assert.ok(single.parts.some(part => part.name === 'head' && part.pivotOnly));
  const isolatedTip = single.parts.find(part => part.id === tip.id);
  assert.deepEqual(isolatedTip.bounds, tip.bounds);
  assert.deepEqual(isolatedTip.location, tip.location);
  assert.deepEqual(isolatedTip.quaternion, tip.quaternion);
  assert.equal(isolatedTip.color, tip.color);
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
  assert.ok(lamp.parts.filter(part => !part.pivotOnly).every(part => part.id === proof.id || part.id.startsWith(proof.id + '/')));

  assert.equal(lamp.parts.find(part => part.name === 'proof-light')?.color, 'c1fff0');

  const gate = await catalog('gate', 'bw-author-gate', '18', '--path', 'docs/guide', '--files', '125');
  const record = await json(gate.dir, 'source.json');
  assert.deepEqual([record.path, record.files], ['docs/guide', 125]);
  assert.ok((await catalog('verify', 'bw-author-gate')).triangles > 0);
});

test('isolate the shipped cottage studies and navigable bridge deck with their parent pivots', async t => {
  const { catalog } = await inScratch(t);
  for (const [model, selector, parent] of [
    ['building-facades', 'cottage_studies', 'cottage'],
    ['spring-bridge', 'deck', 'stone-bridge'],
  ]) {
    const whole = await catalog(model, model + '-whole', '17');
    const isolated = await catalog(model, model + '-part', '17', selector);
    await catalog('verify', model + '-whole');
    await catalog('verify', model + '-part');
    const full = await json(whole.dir, 'three.json');
    const part = await json(isolated.dir, 'three.json');
    const selected = part.parts.find(node => node.name === selector);
    assert.ok(selected, selector);
    assert.equal(selected.parent, parent);
    assert.ok(part.parts.find(node => node.id === selected.parentId)?.pivotOnly);
    assert.deepEqual(selected, full.parts.find(node => node.id === selected.id));
    assert.ok(part.meshes > 0 && part.meshes < full.meshes, selector);
    assert.ok(part.triangles > 0 && part.triangles < full.triangles, selector);
  }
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
  await assert.rejects(catalog('gate', 'bw-author-bad', '--files', '0'), /--files must be/);
  await assert.rejects(catalog('rabbit', 'bw-author-bad', '42', 'missing'), /matched 0 objects/);
  assert.deepEqual(await readdir(dir), []);
  const { dir: job } = await catalog('rabbit', 'bw-author-rabbit', '42', 'ears');
  const original = await readFile(join(job, 'model.glb'));
  await assert.rejects(catalog('rabbit', 'bw-author-rabbit', '43', 'ears'), /EEXIST/);
  assert.deepEqual(await readFile(join(job, 'model.glb')), original);
});
