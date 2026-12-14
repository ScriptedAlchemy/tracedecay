import * as T from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { indexParts, isolate } from './parts.ts';
import build, { type Options } from './bramblewickPresets.ts';
import { daylight } from '../../src/workspaces/agents/squad/village/lighting.ts';

const views = {
  Angled: [0.58, 0.38, 1], Front: [0, 0, 1], Side: [1, 0, 0], Back: [0, 0, -1], Top: [0, 1, 0.0001],
  Left: [-1, 0, 0], Bottom: [0, -1, 0.0001],
} as const;

async function start(options: Options) {
  const root = new T.Group();
  await build(root, options);
  const { parts, resolve, ids } = indexParts(root);
  if (options.parts) return { info: { ...options, parts } };
  let subject = resolve(options.part);
  let current = isolate(subject);
  const scene = new T.Scene();
  const sun = daylight(scene);
  sun.position.set(-3, 5, 3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.003;
  sun.shadow.bias = -0.00024;
  Object.assign(sun.shadow.camera, { left: -1.1, right: 1.1, bottom: -1.1, top: 1.1, near: 0.1, far: 10 });
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(current.model);
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 12);
  const canvas = document.querySelector('canvas')!;
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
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
    const { half } = current;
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
  function describe() {
    frame('Angled');
    const { calls, triangles } = renderer.info.render;
    const label = [options.model, subject.name, ids.get(subject)].filter(Boolean).join(' / ');
    document.title = label + ' · Bramblewick';
    document.querySelector('header')!.textContent =
      `${label} · ${triangles.toLocaleString()} triangles · ${calls} draw call${calls === 1 ? '' : 's'}`;
    return { ...options, dimensions: current.size, calls, triangles, parts };
  }

  const select = document.querySelector('select')!;
  const search = document.querySelector('input')!;
  const status = document.querySelector('output')!;
  const up = document.querySelector<HTMLButtonElement>('#parent')!;
  function list() {
    const term = search.value.trim().toLowerCase();
    select.replaceChildren(new Option('Whole model', ''));
    const items = document.createDocumentFragment();
    for (const p of parts) {
      const label = p.id + ' · ' + p.label + (p.visible ? '' : ' (hidden)');
      if (term && !label.toLowerCase().includes(term)) continue;
      items.append(new Option(label, p.id, false, resolve(p.id) === subject));
    }
    const count = items.childElementCount;
    status.textContent = count + (count === 1 ? ' part' : ' parts');
    up.disabled = subject === root;
    select.append(items);
  }
  function show(id: string) {
    try {
      const next = resolve(id || undefined);
      const replacement = isolate(next);
      scene.remove(current.model);
      current.model.traverse(node => { if (node instanceof T.InstancedMesh) node.dispose(); });
      current = replacement;
      subject = next;
      scene.add(current.model);
      renderer.shadowMap.needsUpdate = true;
      list();
      describe();
    } catch (error) {
      status.textContent = String(error);
    }
  }
  canvas.ondblclick = event => {
    const rect = canvas.getBoundingClientRect();
    const cursor = new T.Vector2(
      2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height,
    );
    const ray = new T.Raycaster();
    ray.setFromCamera(cursor, camera);
    // Pick against the original hierarchy, before the render copy combined its meshes.
    ray.ray.applyMatrix4(current.model.matrixWorld.clone().invert());
    const hit = ray.intersectObject(subject).find(({ object }) => {
      for (let p: T.Object3D | null = object; p && p !== subject; p = p.parent) {
        if (!p.visible) return false;
      }
      return ids.has(object);
    });
    if (hit) {
      search.value = '';
      show(ids.get(hit.object)!);
    }
  };
  up.onclick = () => {
    search.value = '';
    show(ids.get(subject.parent!) ?? '');
  };
  search.oninput = list;
  select.onchange = () => show(select.value);
  document.querySelector('#reset')!.addEventListener('click', () => {
    search.value = '';
    show('');
  });
  function close() {
    controls.dispose();
    current.model.traverse(node => { if (node instanceof T.InstancedMesh) node.dispose(); });
    renderer.dispose();
    // Gallery captures open many independent documents. Return their GPU
    // allocations now instead of waiting for browser-process collection.
    renderer.forceContextLoss();
  }
  list();
  return { frame, info: describe(), close };
}

Object.assign(window, { viewer: start(JSON.parse(document.querySelector('#options')!.textContent!)) });
