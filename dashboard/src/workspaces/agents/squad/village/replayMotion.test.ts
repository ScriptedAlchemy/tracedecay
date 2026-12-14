import { Box3, Group, Mesh, Vector3 } from 'three';
import { expect, it } from 'vitest';
import type { FileObservation, ToolObservation } from '../model.ts';
import { stationApproach } from './activity.ts';
import { addressOf, lots } from './geography.ts';
import { reconstruct, timeline } from './playback.ts';
import { replayMotion } from './replayMotion.ts';
import type { Resident } from './residents.ts';
import { yard } from './workshops.ts';

const start = Date.UTC(2026, 11, 12, 22, 17, 26);
const tool = (id: string, second: number, kind: ToolObservation['kind'], checkoutId = 'main'): ToolObservation => ({
  id, at: new Date(start + second * 1000).toISOString(), kind, status: 'completed', exitCode: 0, checkoutId,
});

function resident(id: string, tools: ToolObservation[], files: FileObservation[] = []): Resident {
  return {
    actor: { id, name: id, provider: 'codex', parentId: null, link: 'root', status: null, startedAt: null, endedAt: null, tools, files },
    place: 0, active: [], requests: 0,
  };
}

const lead = resident('lead', [
  tool('fmt', 0, 'command'),
  tool('check', 1, 'command'),
  tool('build', 2, 'command'),
  tool('inspect', 3, 'command'),
  tool('diff', 4, 'command'),
  tool('search', 5, 'file_search'),
  tool('verify', 6, 'command'),
  tool('test', 8, 'test', 'other-checkout'),
  tool('read', 8, 'file_search', 'other-checkout'),
]);
const worker = resident('worker', [tool('peek', -1, 'web_search'), tool('notify', 7, 'message'), tool('inspect', 8, 'file_search')]);
const streets = [[lead, worker]];
type Motion = ReturnType<typeof replayMotion>;
type Pose = ReturnType<Motion['pose']>;

function renderFrame(motion: Motion, second: number, still = false, scene = streets) {
  const moments = timeline(scene.flat());
  const index = moments.findIndex((moment) => moment.time === start + second * 1000);
  const rows = reconstruct(scene, moments, index).flat();
  const centers = lots(Math.max(...rows.map((row) => row.lot!)) + 1);
  motion.frame(rows.map((row) => {
    const address = addressOf(row, centers[row.lot!]!);
    return {
      ...address,
      direction: -Math.sign(address.angle),
      id: row.actor.id,
      ...(row.recorded && { tasks: row.recorded }),
    };
  }), still);
  return rows;
}

function distance(a: Pick<Pose, 'x' | 'z'>, b: Pick<Pose, 'x' | 'z'>) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

it('keeps five consecutive commands at the terminal, then walks to file search and back to the terminal', () => {
  const motion = replayMotion();
  renderFrame(motion, 0);
  const gate = motion.pose('lead', 0);
  const terminal = motion.pose('lead', 1.19);
  expect(distance(gate, terminal)).toBeGreaterThan(2);
  expect(terminal).toMatchObject({ busy: true, step: 0 });
  for (let second = 1; second <= 4; second++) {
    renderFrame(motion, second);
    for (const elapsed of [0, 0.12, 0.5, 1.19]) {
      expect(motion.pose('lead', second * 1.2 + elapsed)).toEqual(terminal);
    }
  }
  renderFrame(motion, 5);
  expect(distance(motion.pose('lead', 6), terminal)).toBe(0);
  const stacks = motion.pose('lead', 7.19);
  expect(stacks.busy).toBe(true);
  expect(distance(stacks, terminal)).toBeGreaterThan(3);
  renderFrame(motion, 6);
  expect(distance(motion.pose('lead', 7.2), stacks)).toBe(0);
  expect(motion.pose('lead', 8.39)).toEqual(terminal);
});

it('holds through another resident’s turn and starts a new station walk at the same world coordinates', () => {
  const motion = replayMotion();
  renderFrame(motion, 1, true);
  const terminal = motion.pose('lead', 0);
  renderFrame(motion, 7);
  expect(distance(motion.pose('lead', 1.2), terminal)).toBe(0);
  expect(motion.pose('lead', 1.2).busy).toBe(false);
  const workerStart = motion.pose('worker', 1.2);
  expect(distance(motion.pose('worker', 2.39), workerStart)).toBeGreaterThan(0.5);
  renderFrame(motion, 5);
  const seam = motion.pose('lead', 2.4);
  expect(distance(seam, terminal)).toBe(0);
  expect(seam.turn).toBe(terminal.turn);
  const mid = motion.pose('lead', 2.71);
  const stacks = motion.pose('lead', 3.59);
  expect(stacks).toMatchObject({ busy: true, step: 0 });
  expect(distance(terminal, stacks)).toBeGreaterThan(3);
  expect(distance(mid, terminal)).toBeGreaterThan(0.2);
  expect(distance(mid, stacks)).toBeGreaterThan(0.2);
  expect(mid.step).not.toBe(0);
});

it('keeps an idle resident at their own terminal when a checkout neighbor makes their first edit', () => {
  const editor = resident('editor', [tool('read', -1, 'file_search')], [{
    id: 'edit', at: new Date(start + 1000).toISOString(), kind: 'file_change',
    checkoutId: 'main', path: 'ui/screen.tsx', status: 'completed',
  }]);
  const shared = [[editor, resident('idle', [tool('build', 0, 'command')])]];
  const motion = replayMotion();
  renderFrame(motion, 0, true, shared);
  const terminal = motion.pose('idle', 0);
  expect(terminal.busy).toBe(true);

  const rows = renderFrame(motion, 1, false, shared);
  expect(rows.find((row) => row.actor.id === 'editor')).toMatchObject({
    recorded: ['file_change'], home: { area: 'ui' },
  });
  const idle = rows.find((row) => row.actor.id === 'idle')!;
  const { house, angle } = addressOf(idle, lots(idle.lot! + 1)[idle.lot!]!);
  expect(motion.walking('idle')).toBe(false);
  const resting = motion.pose('idle', 1.2);
  expect(resting).toEqual({ ...terminal, busy: false });
  expect(resting).toMatchObject(stationApproach('command', -Math.sign(angle), house));
});

it('keeps an idle owner with their house when another resident moves its file', () => {
  const edit: FileObservation = {
    id: 'edit', at: new Date(start).toISOString(), kind: 'file_change',
    checkoutId: 'main', path: 'ui/screen.tsx', status: 'completed',
  };
  const scene = [[resident('owner', [], [edit]), resident('mover', [], [{
    ...edit, id: 'move', at: new Date(start + 1000).toISOString(),
    action: 'rename', previousPath: edit.path, path: 'app/screen.tsx',
  }])]];
  const motion = replayMotion();
  const before = renderFrame(motion, 0, true, scene)[0]!;
  const owner = renderFrame(motion, 1, false, scene).find((row) => row.actor.id === 'owner')!;
  expect(owner).toMatchObject({ recorded: [], home: { area: 'app' } });
  expect(owner.lot).not.toBe(before.lot);
  const { at } = addressOf(owner, lots(owner.lot! + 1)[owner.lot!]!);
  expect(motion.pose('owner', 1)).toMatchObject({ x: at.x, z: at.z, busy: false, step: 0 });
});

it('retargets an interrupted walk from the last drawn position even when the house moves and observations tie', () => {
  const motion = replayMotion();
  renderFrame(motion, 1, true);
  motion.pose('lead', 0);
  const prior = renderFrame(motion, 5).find((row) => row.actor.id === 'lead')!;
  motion.pose('lead', 1.2);
  const interrupted = motion.pose('lead', 1.48);
  const next = renderFrame(motion, 8).find((row) => row.actor.id === 'lead')!;
  expect(next.lot).not.toBe(prior.lot);
  expect(next.recorded).toEqual(['test', 'file_search']);
  const seam = motion.pose('lead', 1.62);
  expect(distance(seam, interrupted)).toBe(0);
  expect(seam.turn).toBe(interrupted.turn);
  expect(seam.step).toBe(interrupted.step);
  expect(distance(motion.pose('lead', 1.83), seam)).toBeGreaterThan(0.2);
  expect(motion.pose('lead', 2.8).busy).toBe(true);
  motion.pose('worker', 1.62);
  expect(motion.pose('worker', 2.8).busy).toBe(true);
});

it('seeks to the endpoint, starts Play in place, freezes mid-walk and resumes without restarting', () => {
  const motion = replayMotion();
  renderFrame(motion, 1, true);
  const terminal = motion.pose('lead', 0);
  expect(terminal.busy).toBe(true);
  renderFrame(motion, 1);
  expect(motion.pose('lead', 0.1)).toEqual(terminal);
  renderFrame(motion, 5);
  motion.pose('lead', 1.2);
  const mid = motion.pose('lead', 1.5);
  expect(mid.busy).toBe(false);
  // The renderer stops advancing its animation clock on Pause.
  expect(motion.pose('lead', 1.5)).toEqual(mid);
  renderFrame(motion, 5);
  expect(motion.pose('lead', 1.5)).toEqual(mid);
  expect(distance(motion.pose('lead', 1.65), mid)).toBeGreaterThan(0.1);
  expect(motion.pose('lead', 2.39).busy).toBe(true);
  renderFrame(motion, 8, true);
  expect(motion.pose('lead', 2.39).busy).toBe(true);
  motion.clear();
  renderFrame(motion, 1);
  const reopened = motion.pose('lead', 2.39);
  expect(reopened.busy).toBe(false);
  expect(distance(reopened, terminal)).toBeGreaterThan(2);
});

it.each([-1, 1])('walks around the furnished yard on side %s', (direction) => {
  const motion = replayMotion();
  const parcel = { id: 'resident', house: { x: 0, z: 0 }, at: { x: -0.94 * direction, z: 3.7 }, direction };
  motion.frame([{ ...parcel, tasks: ['file_search'] }], true);
  for (const [index, tasks] of ([['web_search', 'test'], ['test', 'file_search']] as const).entries()) {
    motion.frame([{ ...parcel, tasks }]);
    const props = new Group();
    yard(props, 10, tasks[0], [], direction, tasks);
    props.updateMatrixWorld(true);
    const footprints: Box3[] = [];
    props.traverse((part) => {
      if (part instanceof Mesh) footprints.push(new Box3().setFromObject(part).expandByVector(new Vector3(0.18, 0.5, 0.18)));
    });
    for (let tick = 0; tick <= 72; tick++) {
      const at = motion.pose(parcel.id, index * 1.2 + tick / 60);
      const collision = footprints.find((box) => box.containsPoint(new Vector3(at.x, 0.65, at.z)));
      expect(collision, `${tasks[0]} crossed a prop at ${at.x.toFixed(2)}, ${at.z.toFixed(2)}`).toBeUndefined();
    }
    expect(motion.pose(parcel.id, (index + 1) * 1.2).busy).toBe(true);
  }
});
