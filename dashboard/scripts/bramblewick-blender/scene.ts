import {
  Box3, DataTexture, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshStandardMaterial, Scene, Source, Vector3,
  type BufferGeometry, type Color, type Material, type Object3D, type Texture,
} from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { coastalHarbor } from '../../src/workspaces/agents/squad/village/coastalHarbor.ts';
import { coastalRoute } from '../../src/workspaces/agents/squad/village/coastalRoutes.ts';
import { batch } from '../../src/workspaces/agents/squad/village/models.ts';
import { springBridge } from '../../src/workspaces/agents/squad/village/springRiver.ts';
import { river } from '../../src/workspaces/agents/squad/village/springRoutes.ts';
import build, { catalog, type Options } from './bramblewickPresets.ts';
import { indexParts } from './parts.ts';

function collisionMesh(root: Object3D, name: string) {
  root.updateMatrixWorld(true);
  const pieces: BufferGeometry[] = [];
  root.traverseVisible(node => {
    if (!(node instanceof Mesh)) return;
    const instanced = node instanceof InstancedMesh;
    for (let i = 0; i < (instanced ? node.count : 1); i++) {
      const geometry = node.geometry.index ? node.geometry.toNonIndexed() : node.geometry.clone();
      const matrix = new Matrix4();
      if (instanced) node.getMatrixAt(i, matrix);
      for (const attribute of Object.keys(geometry.attributes)) {
        if (attribute !== 'position') geometry.deleteAttribute(attribute);
      }
      geometry.applyMatrix4(matrix.premultiply(node.matrixWorld));
      pieces.push(geometry);
    }
  });
  if (!pieces.length) throw new Error(`No collision geometry for ${name}`);
  const geometry = mergeGeometries(pieces);
  if (!geometry) throw new Error(`Could not combine collision geometry for ${name}`);
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ side: DoubleSide }));
  mesh.name = name;
  return mesh;
}

function crossing(scene: Scene, seed: number) {
  const stone = new Group();
  const fleet = new Group();
  springBridge(stone, seed);
  batch(stone);

  const harbor = coastalHarbor(fleet);
  harbor.moor([{ id: 'boat', berth: 0, label: 'PR', scale: 1.14, state: 'open' }]);
  const carrier = fleet.children.find(child => child.children.length);
  if (!carrier || !harbor.sail('boat', 0)) throw new Error('No boat to sail');
  const frames = [];
  for (let time = 0; harbor.sailing; time += 100) {
    harbor.advance(time, false);
    frames.push([...carrier.position.toArray(), carrier.rotation.y]);
  }
  carrier.position.set(0, 0, 0);
  carrier.rotation.set(0, 0, 0);
  scene.add(collisionMesh(stone, 'Bridge'), collisionMesh(carrier, 'Boat'));

  const route = coastalRoute('observatory');
  const points = [];
  for (let i = 0; i <= 240; i++) {
    const distance = route.near + (route.far - route.near) * i / 240;
    const { at } = route.position({ path: 'observatory', distance, side: 0, facing: 1 });
    if (at.x > river.left + 0.09 && at.x < river.right - 0.09) points.push(at.toArray());
  }
  if (!points.length) throw new Error('The observatory route has no crossing samples');
  return { frames, points, crossing: river.crossing };
}

type SurfaceMaterial = Material & { color?: Color; roughnessMap?: Texture | null; metalnessMap?: Texture | null };

function exportMaterials(root: Object3D) {
  const roughness = new Map<DataTexture, DataTexture>();
  const materials = new Map<Material, Map<string | undefined, Material>>();

  function exportMaterial(source: SurfaceMaterial, tint?: string) {
    const variants = materials.get(source) ?? new Map<string | undefined, Material>();
    materials.set(source, variants);
    const cached = variants.get(tint);
    if (cached) return cached;

    const material = source.clone();
    const rough = material.roughnessMap;
    if (rough instanceof DataTexture && !material.metalnessMap) {
      let packed = roughness.get(rough);
      if (!packed) {
        // glTF shares one texture across green roughness and blue metalness.
        // Keep the roughness samples and leave the metallic factor unscaled.
        const { data, width, height } = rough.image;
        const pixels = data.slice();
        for (let i = 2; i < pixels.length; i += 4) pixels[i] = 255;
        packed = rough.clone();
        packed.source = new Source({ data: pixels, width, height });
        packed.needsUpdate = true;
        roughness.set(rough, packed);
      }
      material.roughnessMap = material.metalnessMap = packed;
    }
    if (tint && material.color) {
      material.color.set(tint);
      material.name = tint;
    }
    variants.set(tint, material);
    return material;
  }

  root.traverseVisible(node => {
    if (!(node instanceof Mesh)) return;
    const tint = node.userData.tint;
    node.material = Array.isArray(node.material)
      ? node.material.map(material => exportMaterial(material, tint))
      : exportMaterial(node.material, tint);
  });
}

async function editableModel(scene: Scene, options: Options) {
  const root = new Group();
  await build(root, options);
  const { parts, ids, resolve } = indexParts(root);
  const subject = resolve(options.part);
  subject.visible = true;
  const hidden: Object3D[] = [];
  subject.traverseVisible(node => {
    hidden.push(...node.children.filter(child => !child.visible));
    const id = ids.get(node);
    if (id === undefined) return;
    node.userData.bwPart = id;
    node.name ||= 'part_' + id.replaceAll('/', '_');
  });
  for (const node of hidden) node.removeFromParent();
  // A rotated part beneath nonuniform scale can have a sheared world matrix.
  // Retain just the ancestor transforms so glTF can preserve the local pivots.
  let model = subject;
  for (let ancestor = subject.parent; ancestor; ancestor = ancestor.parent) {
    const pivot = new Group();
    const id = ids.get(ancestor);
    pivot.name = ancestor.name || (id ? 'part_' + id.replaceAll('/', '_') : 'model');
    if (id) pivot.userData = { bwPart: id, bwPivotOnly: true };
    pivot.position.copy(ancestor.position);
    pivot.quaternion.copy(ancestor.quaternion);
    pivot.scale.copy(ancestor.scale);
    pivot.add(model);
    model = pivot;
  }
  scene.add(model);
  assertGeometry(scene);
  exportMaterials(subject);
  return { parts };
}

function assertGeometry(scene: Object3D) {
  const box = new Box3().setFromObject(scene, true);
  const bounds = [...box.min.toArray(), ...box.max.toArray()];
  if (box.isEmpty() || !bounds.every(Number.isFinite) || box.min.equals(box.max)) {
    throw new Error('The selected model has no finite, visible geometry');
  }
  return bounds;
}

async function prepare(options: Options | { model: 'crossing'; seed: number }) {
  const scene = new Scene();
  const record = 'stage' in options ? await editableModel(scene, options) : crossing(scene, options.seed);
  const buffer = await new GLTFExporter().parseAsync(scene, { binary: true, trs: true });
  if (!(buffer instanceof ArrayBuffer)) throw new Error('Three.js did not produce a binary glTF');
  const bytes = await new Promise<string>((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      done(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(new Blob([buffer]));
  });
  return { bytes, ...record, ...options };
}

async function verify(bytes: string) {
  const buffer = Uint8Array.from(atob(bytes), character => character.charCodeAt(0));
  const { scene } = await new GLTFLoader().parseAsync(buffer.buffer, '');
  const bounds = assertGeometry(scene);
  const parts: object[] = [];
  let meshes = 0;
  let triangles = 0;
  scene.traverse(node => {
    const mesh = node instanceof Mesh ? node : undefined;
    const positions = mesh?.geometry.attributes.position;
    if (mesh && positions) {
      meshes++;
      triangles += (mesh.geometry.index ?? positions).count / 3;
    }
    const id = node.userData.bwPart;
    if (id) {
      parts.push({
        id, name: node.name, pivotOnly: node.userData.bwPivotOnly === true, parent: node.parent?.name, parentId: node.parent?.userData.bwPart,
        triangles: mesh && positions ? (mesh.geometry.index ?? positions).count / 3 : 0,
        bounds: positions ? new Box3().setFromBufferAttribute(positions).getSize(new Vector3()).toArray() : undefined,
        location: node.position.toArray(), scale: node.scale.toArray(), quaternion: node.quaternion.toArray(),
        color: mesh && !Array.isArray(mesh.material) ? mesh.material.color?.getHexString() : undefined,
      });
    }
  });
  if (!meshes || !triangles) throw new Error('Invalid Three.js scene');
  return { meshes, triangles, bounds, parts };
}

Object.assign(window, {
  bramblewick: {
    models: catalog.map(({ id, category, title }) => ({ id, category, title })),
    prepare,
    verify,
  },
});
