import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// Keep the exported triangles and transforms for CPU raycasts without a browser image decoder.
export async function geometryBytes(asset: string) {
  const bytes = gunzipSync(await readFile(join(import.meta.dirname, 'interiors', asset + '.glb.gz')));
  const length = bytes.readUInt32LE(12);
  const source = JSON.parse(bytes.toString('utf8', 20, 20 + length));
  for (const image of source.images ?? []) {
    if ('uri' in image || !Number.isInteger(image.bufferView)) throw new Error('Expected embedded artwork');
  }
  source.materials = source.materials.map(() => ({}));
  const json = Buffer.from(JSON.stringify(source));
  json.copy(bytes, 20);
  bytes.fill(32, json.length + 20, length + 20);
  return Uint8Array.from(bytes).buffer;
}

export async function loadBuilding(asset: string) {
  const { scene } = await new GLTFLoader().parseAsync(await geometryBytes(asset), '');
  scene.updateMatrixWorld(true);
  return scene;
}
