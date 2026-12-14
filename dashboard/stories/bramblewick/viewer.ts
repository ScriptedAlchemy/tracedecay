import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { batch } from '../../src/workspaces/agents/squad/village/models.ts';
import build, { type Options } from './bramblewickPresets.ts';

function isolate(root: T.Group, selector?: string) {
  const parts: { id: string; name: string; type: string; geometry?: string; children: number }[] = [];
  const matches: T.Object3D[] = [];
  function visit(node: T.Object3D, id: string) {
    if (id) {
      parts.push({
        id, name: node.name, type: node.type, children: node.children.length,
        geometry: node instanceof T.Mesh ? node.geometry.type : undefined,
      });
      if (id === selector || (node.name && node.name === selector)) matches.push(node);
    }
    node.children.forEach((child, i) => visit(child, id ? id + '/' + i : String(i)));
  }
  visit(root, '');
  if (selector !== undefined && matches.length !== 1) {
    const candidates = parts.filter(p => p.name && (!matches.length || p.name === selector));
    throw new Error(`Part "${selector}" matched ${matches.length} objects. Use a unique ID from model.json. ` +
      candidates.slice(0, 12).map(p => p.id + ' ' + p.name).join(', '));
  }
  const subject = matches[0] ?? root;
  subject.updateWorldMatrix(true, true);
  subject.matrix.copy(subject.matrixWorld);
  subject.matrixAutoUpdate = false;
  subject.visible = true;
  const model = new T.Group();
  model.add(subject);
  const hidden: T.Object3D[] = [];
  model.traverse(node => { if (!node.visible) hidden.push(node); });
  hidden.forEach(node => node.removeFromParent());
  const bounds = new T.Box3().setFromObject(model, true);
  const size = bounds.getSize(new T.Vector3());
  const span = size.length();
  if (!Number.isFinite(span) || span === 0) throw new Error('The selected model has no finite, visible geometry.');
  batch(model);
  model.scale.setScalar(2 / span);
  model.position.copy(bounds.getCenter(new T.Vector3())).multiplyScalar(-2 / span);
  return { model, parts, size: size.toArray(), half: size.divideScalar(span) };
}

const views = {
  Angled: [0.58, 0.38, 1], Front: [0, 0, 1], Side: [1, 0, 0], Back: [0, 0, -1], Top: [0, 1, 0.0001],
} as const;

async function start(options: Options) {
  const root = new T.Group();
  await build(root, options);
  const { model, parts, size, half } = isolate(root, options.part);
  const scene = new T.Scene();
  const sun = new T.DirectionalLight(0xffe3ae, 2.13);
  sun.position.set(-3, 5, 3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.003;
  sun.shadow.bias = -0.00024;
  Object.assign(sun.shadow.camera, { left: -1.1, right: 1.1, bottom: -1.1, top: 1.1, near: 0.1, far: 10 });
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(model, sun, new T.HemisphereLight(0xfff4e1, 0xffcad7, 1.78));
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 12);
  const canvas = document.querySelector('canvas')!;
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(options.size, options.size, false);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  const draw = () => renderer.render(scene, camera);
  controls.addEventListener('change', draw);
  function frame(view: keyof typeof views) {
    camera.position.fromArray(views[view]).setLength(4);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    const projected = new T.Box3(half.clone().negate(), half.clone()).applyMatrix4(camera.matrixWorldInverse);
    const extent = projected.getSize(new T.Vector3());
    camera.zoom = 1.78 / Math.max(extent.x, extent.y);
    camera.updateProjectionMatrix();
    controls.update();
    draw();
  }
  for (const name of Object.keys(views) as (keyof typeof views)[]) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = () => frame(name);
    document.querySelector('nav')!.append(button);
  }
  frame('Angled');
  const { calls, triangles } = renderer.info.render;
  const label = [options.model, options.part].filter(Boolean).join(' / ');
  document.title = label + ' · Bramblewick';
  document.querySelector('header')!.textContent =
    `${label} · ${triangles.toLocaleString()} triangles · ${calls} draw calls`;
  return { frame, info: { ...options, dimensions: size, calls, triangles, parts } };
}

Object.assign(window, { viewer: start(JSON.parse(document.querySelector('#options')!.textContent!)) });
