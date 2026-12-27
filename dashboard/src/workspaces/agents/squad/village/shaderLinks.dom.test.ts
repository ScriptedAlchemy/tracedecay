import * as T from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { afterEach, expect, it, vi } from 'vitest';
import { drawResources } from './worldGraphics.ts';

// Runs Three itself on a context that only answers. An upgrade that asks for other programs fails here.
function context(parallel = true) {
  const names = new Map<string, number>();
  const linked: object[] = [];
  let ready = true;
  const code = (name: string) => names.get(name) ?? (names.set(name, 0x10000 + names.size), names.get(name)!);
  const answers: Record<string, unknown> = {
    getContextAttributes: () => ({}),
    getSupportedExtensions: () => [],
    getExtension: (name: string) => parallel && name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: code('COMPLETION') } : null,
    getShaderPrecisionFormat: () => ({ precision: 23, rangeMin: 127, rangeMax: 127 }),
    getParameter: (name: number) => name === code('VERSION') ? 'WebGL 2.0' : name === code('SHADING_LANGUAGE_VERSION') ? 'WebGL GLSL ES 3.00'
      : name === code('VIEWPORT') || name === code('SCISSOR_BOX') ? [0, 0, 1, 1] : 4096,
    getProgramParameter: (_: object, name: number) => name === code('COMPLETION') ? ready : name === code('LINK_STATUS') ? true : 0,
    getProgramInfoLog: () => '',
    getShaderInfoLog: () => '',
    isContextLost: () => false,
    checkFramebufferStatus: () => code('FRAMEBUFFER_COMPLETE'),
    linkProgram: (program: object) => { linked.push(program); },
  };
  const gl = new Proxy(answers, {
    get: (own, name: string) => name in own ? own[name] : /^[A-Z]/.test(name) ? code(name)
      : (own[name] = name.startsWith('create') ? () => ({}) : () => null),
  });
  return { gl: gl as unknown as WebGL2RenderingContext, linked, finish(done: boolean) { ready = done; } };
}

function village(parallel = true) {
  const { gl, linked, finish } = context(parallel);
  const renderer = new T.WebGLRenderer({ canvas: document.createElement('canvas'), context: gl });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  renderer.toneMapping = T.ACESFilmicToneMapping;
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, 1, .1, 100);
  camera.position.set(0, 2, 8);
  camera.lookAt(0, 0, 0);
  const sun = new T.DirectionalLight();
  sun.position.set(3, 9, 3);
  sun.castShadow = true;
  scene.add(sun, new T.HemisphereLight());
  scene.fog = new T.Fog(0xffffff, 5, 60);
  const sky = new T.Texture({ width: 4, height: 2 } as HTMLCanvasElement);
  sky.mapping = T.EquirectangularReflectionMapping;
  sky.colorSpace = T.SRGBColorSpace;
  scene.background = sky;
  const put = <P extends T.Object3D>(part: P, casts = true) => { part.castShadow = part.receiveShadow = casts; scene.add(part); return part; };
  const block = () => new T.BoxGeometry(), map = new T.Texture();
  put(new T.Mesh(block(), new T.MeshStandardMaterial()));
  put(new T.Mesh(block(), new T.MeshStandardMaterial({ map, side: T.DoubleSide })));
  put(new T.Mesh(block(), new T.MeshLambertMaterial({ map, alphaTest: .5 })));
  put(new T.Mesh(block(), new T.MeshPhysicalMaterial({ transparent: true, side: T.DoubleSide, clearcoat: 1 })), false);
  const walls = put(new T.InstancedMesh(block(), new T.MeshStandardMaterial({ map }), 2));
  walls.setColorAt(0, new T.Color('red'));
  put(new T.InstancedMesh(block(), new T.MeshLambertMaterial(), 2));
  scene.add(new T.Sprite(new T.SpriteMaterial({ map })));
  const water = new Reflector(new T.PlaneGeometry(9, 9), {});
  water.rotation.x = -Math.PI / 2;
  water.position.y = -1;
  scene.add(water);
  function room() {
    const inside = new T.Group();
    for (let i = 0; i < 6; i++) inside.add(new T.PointLight());
    const bench = new T.Mesh(block(), new T.MeshStandardMaterial({ map, bumpMap: map }));
    bench.castShadow = true;
    inside.add(bench);
    scene.add(inside);
    renderer.shadowMap.needsUpdate = true;
    return inside;
  }
  return { graphics: drawResources(renderer), renderer, scene, camera, linked, finish, room };
}

afterEach(() => { vi.restoreAllMocks(); });

it('links every program of the first frame and of a room before drawing them', () => {
  const { graphics, renderer, scene, camera, linked, room } = village();
  expect(graphics.prelink(scene, camera, false)).toBe(false);
  let ahead = linked.length;
  expect(ahead).toBeGreaterThan(10);
  graphics.draw(scene, camera);
  expect(renderer.info.programs!.map(({ name }) => name)).toEqual(expect.arrayContaining(['BackgroundCubeMaterial', 'CubemapFromEquirect']));
  expect(linked.length - ahead).toBe(0);

  room();
  graphics.prelink(scene, camera, true);
  expect(linked.length).toBeGreaterThan(ahead);
  ahead = linked.length;
  for (let frame = 0; frame < 2; frame++) {
    graphics.draw(scene, camera);
    renderer.shadowMap.needsUpdate = true;
  }
  expect(linked.length - ahead).toBe(0);
  // The same room again asks for nothing.
  graphics.prelink(scene, camera, true);
  expect(linked.length - ahead).toBe(0);
});

it('asks for none of a room\'s programs when it is left before it is drawn', () => {
  const { graphics, renderer, scene, camera, linked, room } = village();
  graphics.prelink(scene, camera, false);
  graphics.draw(scene, camera);
  const street = new Set(renderer.info.programs);
  const used = vi.mocked(vi.spyOn(renderer.getContext(), 'useProgram'));
  const inside = room();
  graphics.prelink(scene, camera, true);
  inside.removeFromParent();
  renderer.shadowMap.needsUpdate = true;
  graphics.stopWaiting(scene, camera);
  const before = linked.length;
  graphics.draw(scene, camera);
  expect(linked).toHaveLength(before);
  const programs = new Set([...street].map(({ program }) => program));
  expect(used.mock.calls.filter(([program]) => program && !programs.has(program))).toEqual([]);
});

it('leaves the scene as it was', () => {
  const { graphics, renderer, scene, camera } = village();
  const { fog, background } = scene, order: T.Object3D[] = [];
  scene.traverse(part => { order.push(part); });
  graphics.prelink(scene, camera, false);
  expect(scene.fog).toBe(fog);
  expect(scene.background).toBe(background);
  expect(renderer.getRenderTarget()).toBeNull();
  expect(renderer.shadowMap.needsUpdate).toBe(true);
  expect(renderer.info.render.calls).toBe(0);
  const after: T.Object3D[] = [];
  scene.traverse(part => { after.push(part); });
  expect(after).toEqual(order);
});

it('waits for the driver, but never longer than the limit', () => {
  const { graphics, scene, camera, finish } = village();
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
  finish(false);
  expect(graphics.prelink(scene, camera, false)).toBe(true);
  now.mockReturnValue(3900);
  expect(graphics.linked()).toBe(false);
  now.mockReturnValue(4100);
  expect(graphics.linked()).toBe(true);
});

it('draws at once where the driver cannot report progress or linking ahead fails', () => {
  const plain = village(false);
  expect(plain.graphics.prelink(plain.scene, plain.camera, false)).toBe(false);
  expect(plain.linked).toHaveLength(0);

  const broken = village();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { fog } = broken.scene;
  const compile = vi.spyOn(broken.renderer, 'compile').mockImplementation(() => { throw new Error('changed'); });
  broken.finish(false);
  expect(broken.graphics.prelink(broken.scene, broken.camera, true)).toBe(false);
  expect(warning).toHaveBeenCalledOnce();
  expect(broken.scene.fog).toBe(fog);
  compile.mockRestore();
  broken.graphics.draw(broken.scene, broken.camera);
  expect(broken.linked.length).toBeGreaterThan(10);
});
