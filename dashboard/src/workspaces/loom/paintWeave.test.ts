import { expect, it } from 'vitest';
import type { SceneFrame } from '../../viz/scene/Stage';
import type { Target } from '../../viz/scene/motion';
import { layoutTemporalScene } from '../../viz/temporal/layout.ts';
import { layoutSpindle } from '../../viz/temporal/spindle.ts';
import type { JourneyLane, JourneyProjection, LayoutOptions, SceneWindow } from '../../viz/temporal/types.ts';
import { paintWeave } from './paintWeave.ts';
import { weaveThreads } from './weave.ts';

const root: JourneyLane = {
  id: 'root', sessionId: 'root', provider: 'codex', label: 'Review the change', agent: null,
  start: 100, end: 900, endSource: null, parentId: null, depth: 0, isSubagent: false,
  messages: 0, editedFilesRecorded: false, editedFileCount: 0, models: [],
};
const page: JourneyProjection = {
  lanes: [root, { ...root, id: 'test', sessionId: 'test', label: 'Run tests', parentId: root.id,
    start: 300, depth: 1, isSubagent: true }],
  relations: [{ id: 'fork', fromLaneId: root.id, toLaneId: 'test', time: 300,
    grade: 'explicit', kind: 'spawn', basis: 'Delegated' }],
  events: [{ id: 'run', laneId: 'test', kind: 'test_run', time: 600, sequence: 1,
    grade: 'exact', source: 'recorded_event', label: 'Tests complete', detail: null, ref: 'run' }],
  extent: { start: 100, end: 900 },
  stats: { lanes: 2, roots: 1, subagents: 1, messages: 0, undated: 0, openEnded: 0, hollow: 2,
    providers: [{ id: 'codex', lanes: 2, messages: 0 }] },
};

type Point = { x: number; y: number };

function draw(width: number, height: number, view: SceneWindow, time: number | null,
  { journey = page, selected = null }: { journey?: JourneyProjection; selected?: string | null } = {}) {
  const options: LayoutOptions = {
    viewport: { width, left: 0, right: 0, window: { start: 0, end: 1000 } },
    branches: { collapsed: new Set<string>(), expanded: new Set<string>() },
    selectedLaneId: selected, selectedEventId: 'run', reveal: { time: 600, laneId: 'test', sequence: 1 },
    denseLaneThreshold: 48,
  };
  const model = layoutSpindle(journey, layoutTemporalScene(journey, options), options);
  const gradient = () => ({ addColorStop() {} });
  const strokes: { colour: string; width: number; dashed: boolean; points: Point[] }[] = [];
  let points: Point[] = [], dashed = false;
  const ctx = {
    createLinearGradient: gradient, createRadialGradient: gradient,
    measureText: (text: string) => ({ width: text.length * 7 }),
    save() {}, restore() { dashed = false; }, setLineDash(dash: number[]) { dashed = dash.length > 0; }, translate() {}, rotate() {}, rect() {}, clip() {}, fillRect() {},
    beginPath() { points = []; }, lineTo(x: number, y: number) { points.push({ x, y }); },
    stroke() { strokes.push({ colour: ctx.strokeStyle as string, width: ctx.lineWidth, dashed, points }); },
    moveTo() {}, arc() {}, roundRect() {}, fill() {},
    strokeRect() {}, fillText() {},
  } as unknown as CanvasRenderingContext2D;
  const targets: Target[] = [];
  const sprites: Parameters<SceneFrame['sprite']>[] = [];
  paintWeave({
    width, height, ctx, light: false, hover: null, reducedMotion: false, now: 0, dt: 16,
    ease: (_, target) => target, invalidate() {},
    sprite: (...args) => sprites.push(args),
    hit: (id, label, x, y, width, height, stroke) => targets.push({ id, label, x, y, width, height, stroke }),
  }, {
    model, threads: weaveThreads(journey), relations: journey.relations, positions: new Map(),
    view, atlas: null, selected, stop: 'run', time, reduced: false,
  });
  /** The strokes along the line that picks `id`, without the dark outline below them. */
  const drawn = (id: string) => {
    const line = targets.find(t => t.id === id)!.stroke!.points;
    return strokes.filter(s => s.colour !== '#01060b' && JSON.stringify(s.points) === JSON.stringify(line));
  };
  return { targets, sprites, drawn };
}

it.each([[340, 208], [1100, 520]])('mounts the read head on the revealed event at %ipx', (width, height) => {
  const { targets, sprites } = draw(width, height, { start: 200, end: 800 }, 600);
  const left = Math.min(32, width * .06);
  const head = left + (width - 2 * left) * 2 / 3;
  const event = targets.find(t => t.id === 'run')!;
  expect(event.x + event.width / 2).toBeCloseTo(head);
  expect(sprites).toContainEqual(['stud', expect.closeTo(head), height - 44, expect.any(Number)]);
  const points = (id: string) => targets.find(t => t.id === id)!.stroke!.points;
  expect(points('fork')[0]).toEqual(points('test')[0]);
  expect(points('root')[0]!.x).toBeCloseTo(left);
  expect(points('test').at(-1)!.x).toBeCloseTo(head);
  const labels = targets.filter(t => t.id.startsWith('label:'));
  expect(labels.length).toBeGreaterThan(0);
  for (const label of labels) {
    expect(label.x).toBeGreaterThanOrEqual(left);
    expect(label.x + label.width).toBeLessThanOrEqual(width - left);
    expect(label.y + label.height).toBeLessThan(height - 44);
    expect(label.x > event.x + event.width || label.x + label.width < event.x ||
      label.y > event.y + event.height || label.y + label.height < event.y).toBe(true);
  }
});

it.each([null, 600])('does not pin an absent or off-camera time (%s) to a roller', time => {
  const { sprites, targets } = draw(340, 208, { start: 0, end: 200 }, time);
  expect(sprites.some(([name]) => name === 'stud')).toBe(false);
  expect(targets.some(t => t.id === 'fork' || t.id === 'run')).toBe(false);
});

it('joins a child to its parent only where the delegation is recorded, and marks an inferred one as uncertain', () => {
  const view = { start: 200, end: 800 };
  const line = ({ targets }: ReturnType<typeof draw>, id: string) => targets.find(t => t.id === id)!.stroke!.points;
  const recorded = draw(1100, 520, view, 600);
  expect(line(recorded, 'test')[0]).toEqual(line(recorded, 'fork')[0]);
  expect(recorded.drawn('fork')).toMatchObject([{ dashed: false }]);

  const inferred = draw(1100, 520, view, 600,
    { journey: { ...page, relations: page.relations.map(link => ({ ...link, grade: 'inferred' as const })) } });
  const [from, to] = line(inferred, 'fork');
  expect(line(inferred, 'fork')).toHaveLength(2);
  expect(to).toEqual(line(inferred, 'test')[0]);
  expect(Math.abs(from!.y - to!.y)).toBeGreaterThan(20);
  expect(inferred.drawn('fork')).toMatchObject([{ dashed: true }]);
});

it('brings the selected thread forward in its own colour', () => {
  const view = { start: 200, end: 800 };
  const [root] = draw(1100, 520, view, 600, { selected: 'root' }).drawn('root');
  const [behind] = draw(1100, 520, view, 600, { selected: 'test' }).drawn('root');
  expect(root!.width).toBeGreaterThan(behind!.width);
  expect(root!.colour).not.toBe(behind!.colour);
});
