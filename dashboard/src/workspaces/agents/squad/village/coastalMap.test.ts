import * as T from 'three';
import { expect, it } from 'vitest';
import { coastalMap } from './coastalMap.ts';
import { reconstruct, timeline } from './playback.ts';

const width = 1200, height = 800;

it('keeps the same ground under the cursor through zoom in, zoom out and viewpoint restore', () => {
  let wheel: (event: WheelEvent) => void = () => { throw new Error('Missing wheel listener'); };
  const canvas = {
    clientWidth: width, clientHeight: height, dataset: {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    addEventListener: (_type: string, listener: typeof wheel) => { wheel = listener; },
  } as unknown as HTMLCanvasElement;
  const map = coastalMap(canvas, () => {}, () => {}, () => {}, () => {}, () => {});
  const camera = new T.PerspectiveCamera(50, width / height, .055, 145);
  map.plan(new Map([
    ['west', { at: new T.Vector3(-40, 0, -30), facing: 0 }],
    ['east', { at: new T.Vector3(40, 0, 30), facing: 0 }],
  ]), new Map());
  map.position(camera, new T.Vector3(), true);
  const draw = () => map.frame(camera, 'west', 0, true, new Map(), new Map());
  const scroll = (clientX: number, clientY: number, deltaY: number) => {
    wheel({ clientX, clientY, deltaY, preventDefault() {} } as WheelEvent);
    draw();
  };
  const ground = (x: number, y: number) => {
    const ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2(x * 2 / width - 1, 1 - y * 2 / height), camera);
    return ray.ray.intersectPlane(new T.Plane(new T.Vector3(0, 1, 0), -map.viewpoint().y), new T.Vector3())!;
  };
  const expectPixel = (at: T.Vector3, x: number, y: number) => {
    const p = at.clone().project(camera);
    expect((1 + p.x) * width / 2).toBeCloseTo(x, 2);
    expect((1 - p.y) * height / 2).toBeCloseTo(y, 2);
  };

  map.restore({ x: 0, y: .9, z: 0, width: 36 });
  draw();
  for (const [x, y, deltaY] of [[900, 100, -120], [240, 690, 120], [240, 690, 120]] as const) {
    const before = ground(x, y);
    const { width: span } = map.viewpoint();
    const pitch = camera.getWorldDirection(new T.Vector3()).y;
    scroll(x, y, deltaY);
    expect(Math.sign(map.viewpoint().width - span)).toBe(Math.sign(deltaY));
    expect(camera.getWorldDirection(new T.Vector3()).y).not.toBeCloseTo(pitch, 3);
    expectPixel(before, x, y);
  }

  const saved = map.viewpoint();
  const anchor = ground(900, 100);
  scroll(300, 600, -120);
  expect(map.viewpoint()).not.toEqual(saved);
  map.restore(saved);
  draw();
  expect(map.viewpoint()).toEqual(saved);
  expectPixel(anchor, 900, 100);
  scroll(900, 100, -120);
  expectPixel(anchor, 900, 100);

  map.restore({ x: 5, y: .9, z: 3, width: 100 });
  draw();
  const edge = ground(240, 690);
  scroll(240, 690, 120);
  expect(map.viewpoint().width).toBe(111);
  expectPixel(edge, 240, 690);
});

it.each([['before', false], ['after', true]] as const)(
  'opens at the walker when the map is asked for %s the first frame of the street', (_name, drawn) => {
    const canvas = { clientWidth: width, clientHeight: height, dataset: {}, addEventListener() {} } as unknown as HTMLCanvasElement;
    const map = coastalMap(canvas, () => {}, () => {}, () => {}, () => {}, () => {});
    const camera = new T.PerspectiveCamera(50, width / height, .055, 145), door = new T.Vector3(40, 0, 300);
    const draw = () => map.frame(camera, 'door', 0, true, new Map(), new Map());
    map.plan(new Map([['square', { at: new T.Vector3(), facing: 0 }], ['door', { at: door, facing: 0 }]]), new Map());
    map.position(camera, door, false);
    if (drawn) draw();
    map.position(camera, door, true);
    draw();
    expect(map.viewpoint()).toEqual({ x: 40, y: .9, z: 300, width: 40.5 });
  });

it('frames recorded gates independently of live positions and returns to the panned map', () => {
  const canvas = { clientWidth: 390, clientHeight: 800, dataset: {}, addEventListener() {} } as unknown as HTMLCanvasElement;
  const map = coastalMap(canvas, () => {}, () => {}, () => {}, () => {}, () => {});
  const camera = new T.PerspectiveCamera(50, 390 / 800, .055, 145);
  const doors = new Map([['west', 'mill'], ['east', 'forge']]);
  map.plan(new Map([
    ['mill', { at: new T.Vector3(-22, 0, 0), facing: 0 }],
    ['forge', { at: new T.Vector3(22, 0, 0), facing: 0 }],
  ]), doors);
  const live = new Map([['west', new T.Vector3(9, 0, 0)], ['east', new T.Vector3(-9, 0, 0)]]);
  const draw = () => map.frame(camera, 'mill', 0, true, live, new Map());
  map.position(camera, new T.Vector3(), true);
  const snapshot = { x: 2, y: .9, z: 4, width: 24 };
  map.update([], 'west', false, false, false, new Map(), null);
  map.restore(snapshot);
  draw();
  const clip = { moment: { time: 0, records: [] }, reducedMotion: true };
  for (const [id, x] of [['west', -22], ['east', 22]] as const) {
    map.update([], id, false, true, false, new Map(), null, clip);
    draw();
    expect(map.viewpoint().x).toBe(x);
  }
  map.update([], 'west', false, false, false, new Map(), null);
  draw();
  expect(map.viewpoint()).toEqual(snapshot);
});

it('zooms on the chosen resident when the button is pressed before a frame has shown the choice', () => {
  const canvas = { clientWidth: 1200, clientHeight: 800, dataset: {}, addEventListener() {} } as unknown as HTMLCanvasElement;
  const map = coastalMap(canvas, () => {}, () => {}, () => {}, () => {}, () => {});
  const camera = new T.PerspectiveCamera(50, 1.5, .055, 145);
  map.plan(new Map([
    ['mill', { at: new T.Vector3(-22, 0, 0), facing: 0 }], ['forge', { at: new T.Vector3(22, 0, 0), facing: 0 }],
  ]), new Map([['west', 'mill'], ['east', 'forge']]));
  const draw = () => {
    map.position(camera, new T.Vector3(), true);
    map.frame(camera, 'mill', 0, true, new Map(), new Map());
  };
  draw();
  map.update([], 'east', false, false, false, new Map(), null);
  draw();
  const chosen = map.viewpoint();
  map.reset();
  draw();
  expect(map.viewpoint().x).not.toBeCloseTo(chosen.x);

  map.update([], null, false, false, false, new Map(), null);
  map.update([], 'east', false, false, false, new Map(), null);
  map.zoom(1.25);
  draw();
  expect(map.viewpoint()).toEqual({ ...chosen, width: chosen.width / 1.25 });
});

it('frames the selected workbench for a resident with two outcomes at one recorded address', () => {
  const canvas = { clientWidth: 390, clientHeight: 800, dataset: {}, addEventListener() {} } as unknown as HTMLCanvasElement;
  const map = coastalMap(canvas, () => {}, () => {}, () => {}, () => {}, () => {});
  const camera = new T.PerspectiveCamera(50, 390 / 800, .055, 145);
  map.plan(new Map([['yard', { at: new T.Vector3(4, 0, 0), facing: 0 }]]), new Map([['lead', 'yard']]));
  map.position(camera, new T.Vector3(), true);
  const at = '2026-12-10T10:00:00Z';
  const lead = {
    actor: {
      id: 'lead', provider: 'codex', name: 'Rowan', link: 'root', parentId: null, startedAt: null, endedAt: null,
      status: null, files: [{ id: 'edit', path: 'a.ts', checkoutId: 'west', kind: 'file_change', status: 'completed', at }],
      tools: [{ id: 'build', checkoutId: 'west', kind: 'test', status: 'failed', exitCode: 7, at }],
    },
    active: [], requests: 0, place: 0,
  } as const;
  const moments = timeline([lead]);
  const rows = reconstruct([[lead]], moments, 0);
  const focus = (selectedRecord: number) => {
    map.update(rows, 'lead', false, true, false, new Map(), null,
      { moment: moments[0]!, reducedMotion: true, selectedRecord });
    map.frame(camera, 'yard', 0, true, new Map(), new Map());
    return map.viewpoint().x;
  };
  const edit = focus(0);
  const test = focus(1);
  expect(edit).toBeGreaterThan(test);
  expect(focus(0)).toBeCloseTo(edit);
});
