import type { Group, Intersection, Mesh, Object3D } from 'three';
import { Box3, Color, Raycaster, Vector3 } from 'three';
import { ball, beam, box, point, v } from './models.ts';
import { finishSurface } from './surfaces.ts';
import type { Wear } from './wear.ts';

type Kind = 'boat' | 'home' | 'landmark';

const moss = new Color('#59604b');
const leaves = ['#355938', '#698841', '#a4b83e'] as const;
const plank = '#7c5037';

const lampClearance = 0.3;

export function weather(structure: Group, level: Wear, kind: Kind) {
  if (!level) return;
  structure.updateWorldMatrix(true, true);
  const solids: Mesh[] = [];
  const lit: Mesh[] = [];
  const lamp = new Box3();
  structure.traverse((part) => {
    if (!(part as Mesh).isMesh) return;
    if (insideLamp(part)) lit.push(part as Mesh);
    else solids.push(part as Mesh);
  });
  for (const part of lit) lamp.expandByObject(part);
  lamp.applyMatrix4(structure.matrixWorld.clone().invert()).expandByScalar(lampClearance);
  const site = surface(structure, solids, lamp);
  // Tint the individual parts before batching. Never mutate shared materials
  // or cover the proof lamp and CI pennant.
  const tint = new Color();
  for (const part of [...solids, ...lit])
    if (part.name !== 'proof-light')
      part.userData.tint =
        '#' + tint.set(part.userData.tint ?? '#ffffff').lerp(moss, level * 0.19).getHexString();
  const stages = kind === 'boat' ? hullStages : facadeStages;
  for (let stage = 0; stage < level; stage++) stages[stage]!(structure, site, kind);
}

function insideLamp(part: Object3D | null): boolean {
  return !!part && (part.name === 'proof-lamp' || insideLamp(part.parent));
}

type Site = (from: Vector3, toward: Vector3) => Vector3 | null;

// Returns the first bare surface point in structure space, or null when the ray
// misses or lands where growth would hide the proof lamp.
function surface(structure: Group, solids: Mesh[], lamp: Box3): Site {
  const ray = new Raycaster();
  const hits: Intersection[] = [];
  return (from, toward) => {
    ray.set(structure.localToWorld(from.clone()), toward.clone().transformDirection(structure.matrixWorld));
    hits.length = 0;
    ray.intersectObjects(solids, false, hits);
    if (!hits.length) return null;
    const at = structure.worldToLocal(hits[0]!.point.clone());
    return lamp.containsPoint(at) ? null : at;
  };
}

const front = v(0, 0, -1),
  down = v(0, -1, 0);
// Homes keep growth below the pennant that distress() raises at y 2.1 beside
// the door; landmarks hold their pennant far above the wall.
const ivyTop = { home: 1.9, landmark: 2.4, boat: 0 } as const;
// Roof moss stays inside the lot's height and under a landmark's request and
// activity lamps.
const growthTop = { home: 5.4, landmark: 4, boat: 0 } as const;

function mossFacade(root: Group, site: Site, kind: Kind) {
  for (let x = -1.6; x <= 1.6; x += 0.4) {
    const at = site(v(x, 0.24, 9), front);
    if (at) ball(root, leaves[0], at.x, at.y, at.z + 0.05, 0.27, 0.13, 0.15);
  }
  for (const [x, z] of [
    [-0.85, -0.6],
    [0.95, 0.1],
    [-0.3, 0.45],
  ] as const) {
    const at = site(v(x, 12, z), down);
    if (at && at.y + 0.13 < growthTop[kind]) ball(root, '#6f8a3e', at.x, at.y + 0.03, at.z, 0.36, 0.1, 0.32);
  }
  for (const x of [-1.9, 1.9]) {
    const at = site(v(x, 0.3, 9), front);
    const z = Math.min(at?.z ?? 1.6, 2.2) + 0.12;
    for (const lean of [-0.3, 0, 0.3])
      point(root, leaves[1], x + lean * 0.3, 0.23, z, 0.07, 0.4).rotation.z = lean;
  }
}

function overgrownFacade(root: Group, site: Site, kind: Kind) {
  for (const side of [-1, 1])
    for (const offset of [1.05, 1.4])
      for (let y = 0.4, i = 0; y <= ivyTop[kind]; y += 0.22, i++) {
        const x = side * (offset + Math.sin(y * 4 + offset) * 0.08);
        const at = site(v(x, y, 9), front);
        if (at) ball(root, leaves[i % 3]!, at.x, at.y, at.z + 0.06, 0.2, 0.17, 0.1).rotation.z = side * 0.5;
      }
  for (const [x, z] of [
    [-2.15, 0.9],
    [-2.2, 0.35],
    [-1.95, 0.45],
  ] as const)
    ball(root, '#4c6e3a', x, 0.3, z, 0.42, 0.3, 0.4);
  for (const x of [-2.2, -1.75, 2.05])
    point(root, '#8aa040', x, 0.47, 1.85 - Math.abs(x) * 0.25, 0.06, 0.9).rotation.z = Math.sign(x) * 0.22;
  const wall = site(v(1.7, 0.7, 9), front);
  if (wall) box(root, plank, 1.7, 0.72, wall.z + 0.06, 0.16, 1.4, 0.07).rotation.z = 0.3;
}

function disrepairFacade(root: Group, site: Site, kind: Kind) {
  const door = site(v(0, 0.8, 9), front);
  if (door)
    for (const tilt of [-0.55, 0.5])
      box(root, '#876444', 0, 0.8, door.z + 0.07, 1.05, 0.15, 0.06).rotation.z = tilt;
  for (const [x, z] of [
    [-0.4, -0.1],
    [0.6, -0.9],
    [-1.1, 0.3],
  ] as const) {
    const at = site(v(x, 12, z), down);
    if (at && at.y + 0.17 < growthTop[kind])
      ball(root, leaves[2], at.x, at.y + 0.04, at.z, 0.42, 0.13, 0.38);
  }
  const yard = kind === 'landmark' ? 2.35 : 2.15;
  box(root, plank, -1.15, 0.06, yard, 1.25, 0.1, 0.17).rotation.y = 0.28;
  box(root, '#ac8050', 1.2, 0.05, yard + 0.05, 0.95, 0.09, 0.15).rotation.y = -0.4;
  for (let j = 0; j < 5; j++)
    ball(root, '#62584c', 0.05 + j * 0.27, 0.1, yard - 0.12 + (j % 2) * 0.16, 0.13, 0.1, 0.12);
  const tree = kind === 'landmark' ? v(-1.95, 0.02, -1.4) : v(-2.05, 0.02, -1.7);
  beam(root, '#6a4a32', tree, tree.clone().add(v(0.18, 2.2, 0)), 0.09);
  ball(root, leaves[1], tree.x + 0.2, 2.5, tree.z, 0.55, 0.5, 0.5);
  ball(root, leaves[0], tree.x + 0.05, 2.1, tree.z, 0.4);
}

const facadeStages: ((root: Group, site: Site, kind: Kind) => void)[] = [
  mossFacade,
  overgrownFacade,
  disrepairFacade,
];

function mossHull(root: Group, site: Site) {
  for (const side of [-1, 1])
    for (let i = 0; i < 7; i++) {
      const at = site(v(side * 4, 0.14, -0.95 + i * 0.3), v(-side, 0, 0));
      if (at) ball(root, leaves[i % 2]!, at.x + side * 0.03, at.y, at.z, 0.09, 0.12, 0.2);
    }
}

function overgrownHull(root: Group, site: Site) {
  for (const side of [-1, 1])
    for (const z of [-0.55, 0.15, 0.75]) {
      const at = site(v(side * 4, 0.3, z), v(-side, 0, 0));
      if (!at) continue;
      const top = at.clone().add(v(side * 0.03, 0, 0));
      const vine = beam(root, leaves[0], top, top.clone().add(v(side * 0.04, -0.3, 0.06)), 0.035);
      // Reuse the hull fittings' material so stems join their instanced draw.
      finishSurface(vine, 'timber');
      ball(root, leaves[1], top.x, top.y - 0.3, top.z + 0.06, 0.07, 0.11, 0.08);
    }
  for (const [x, z] of [
    [-0.2, -0.85],
    [0.25, -0.6],
  ] as const) {
    const at = site(v(x, 6, z), down);
    if (at) ball(root, '#6f8a3e', at.x, at.y + 0.03, at.z, 0.24, 0.08, 0.3);
  }
}

function disrepairHull(root: Group, site: Site) {
  for (let z = -0.8; z <= 0.9; z += 0.34) {
    const at = site(v(4, 0.07, z), v(-1, 0, 0));
    if (at) ball(root, '#8d8778', at.x + 0.02, at.y, at.z, 0.07, 0.06, 0.08);
  }
  for (const side of [-1, 1]) {
    const rail = site(v(side * 4, 0.3, side * 0.4), v(-side, 0, 0));
    if (rail) {
      const brace = box(root, '#76523c', rail.x + side * 0.05, 0.2, rail.z, 0.05, 0.08, 0.7);
      brace.rotation.x = side * 0.45;
      finishSurface(brace, 'timber');
    }
  }
}

const hullStages: ((root: Group, site: Site) => void)[] = [mossHull, overgrownHull, disrepairHull];
