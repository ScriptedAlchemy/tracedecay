const { createHash } = require('node:crypto');
const { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { dirname, join, resolve } = require('node:path');
const { gunzipSync } = require('node:zlib');

const interiors = resolve(__dirname, '../../src/workspaces/agents/squad/village/interiors');

// The game loads a kit by its original filename. Organize the artist's
// library by subject, keeping build status and source IDs separate.
const packedModels = {
  streets: { category: 'Building facades', id: 'building-facades', title: 'Six building façades',
    stage: 'Installed', roots: ['cottage', 'forge', 'glasshouse', 'library', 'mill', 'observatory'] },
  gate: { category: 'Town gates', id: 'town-gate', title: 'Town gate parts', stage: 'Installed' },
  workshop: { category: 'Interiors', id: 'function-workshop', title: 'Function workshop', stage: 'Installed' },
  house: { category: 'Interiors', id: 'file-house-shell', title: 'File house cutaway', stage: 'Intermediate' },
  garden: { category: 'Landscapes', id: 'garden-valley', title: 'Garden valley', stage: 'Intermediate' },
};

// Three writes embedded images at the tail of the BIN chunk in whichever
// order the browser encodes them. Repack that tail in glTF image order so
// identical presets hash alike. Never rewrite a supplied or installed file.
function orderTextures(glb) {
  const end = 20 + glb.readUInt32LE(12);
  const model = JSON.parse(glb.toString('utf8', 20, end));
  if (!model.images || model.images.length < 2) return glb;
  const views = model.bufferViews;
  const first = views.length - model.images.length;
  const order = model.images.map(image => image.bufferView);
  if (!order.toSorted((a, b) => a - b).every((id, i) => id === first + i)) {
    throw new Error('Expected the Three exporter to put image views last');
  }
  const bin = glb.subarray(end + 8);
  let offset = views[first].byteOffset;
  const chunks = [bin.subarray(0, offset)];
  model.bufferViews = views.slice(0, first);
  for (const image of model.images) {
    const view = views[image.bufferView];
    chunks.push(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength));
    image.bufferView = model.bufferViews.length;
    model.bufferViews.push({ ...view, byteOffset: offset });
    offset += view.byteLength;
  }
  if (offset !== bin.length) throw new Error('Unexpected image padding in exported model');
  const json = Buffer.from(JSON.stringify(model));
  const padding = Buffer.alloc((4 - json.length % 4) % 4, 0x20);
  const header = Buffer.from(glb.subarray(0, 20));
  header.writeUInt32LE(28 + json.length + padding.length + bin.length, 8);
  header.writeUInt32LE(json.length + padding.length, 12);
  return Buffer.concat([header, json, padding, glb.subarray(end, end + 8), ...chunks]);
}

// Compare the actual GLBs, including their materials. Different catalog
// names and gzip headers don't warrant a second file.
async function exportCollection(dir, entries, generate, packed = interiors) {
  const names = (await readdir(packed)).filter(name => name.endsWith('.glb.gz')).sort();
  for (const id of Object.keys(packedModels)) {
    if (!names.includes(id + '.glb.gz')) throw new Error('Missing ' + id + '.glb.gz in ' + packed);
  }
  const files = new Map();
  const defaults = { seed: 42, stage: 0, wear: 0, verified: false, path: 'src/index.ts', files: 1 };
  async function include({ category, id, title, ...source }, bytes) {
    if (!/^[a-z0-9-]+$/.test(id) || !/^[A-Za-z][A-Za-z0-9 -]*$/.test(category)) {
      throw new Error('Invalid collection path ' + category + '/' + id);
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const key = category + '/' + id;
    const previous = files.get(sha256);
    if (previous) {
      previous.aliases.push(key);
      return;
    }
    const path = key + '.glb';
    await mkdir(join(dir, category), { recursive: true });
    await writeFile(join(dir, path), bytes, { flag: 'wx' });
    files.set(sha256, { category, id, title, ...source, path, sha256, bytes: bytes.length, aliases: [] });
  }
  await mkdir(dir);
  try {
    for (const name of names) {
      const id = name.slice(0, -7);
      if (!Object.hasOwn(packedModels, id)) throw new Error('Choose a shelf for ' + name);
      await include({ ...packedModels[id], source: name }, gunzipSync(await readFile(join(packed, name))));
    }
    for (const { id, category, title } of entries) {
      if (Object.values(packedModels).some(asset => asset.id === id)) continue;
      const bytes = await generate({ ...defaults, model: id });
      await include({ category, id, title, stage: 'Preset', source: id }, orderTextures(bytes));
    }
    const assets = [...files.values()];
    await writeFile(join(dir, 'collection.json'), JSON.stringify({ defaults, assets }, null, 2) + '\n');
    return { dir, unique: assets.length, aliases: assets.reduce((n, file) => n + file.aliases.length, 0) };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Write a job under a name that no reader lists, then give it its own. The model server
 * takes every named job for a finished one, also after a stopped export.
 */
async function writeJob(dir, files) {
  const jobs = dirname(dir);
  await mkdir(jobs, { recursive: true });
  const staging = await mkdtemp(join(jobs, '.catalog-'));
  try {
    for (const [name, contents] of Object.entries(files)) await writeFile(join(staging, name), contents);
    // An empty directory of that name must also be refused, and renaming would replace it.
    await mkdir(dir);
    await rename(staging, dir);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

module.exports = { exportCollection, writeJob };
