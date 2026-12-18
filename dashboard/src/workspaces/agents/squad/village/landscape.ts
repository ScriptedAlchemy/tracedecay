import * as T from 'three';
import { region } from './region.ts';
import { batch, bevelBox as box, disc, group, panel, point, shape, tau, type Paint } from './models.ts';
import { brush, leaves, paper } from './paint.ts';
import { foliage, post } from './town.ts';
import { streetTree } from './streetTrees.ts';
import { stream } from './geography.ts';
import { planting, valley, type LandscapeUse, type Plant, type Planting, type Valley } from './valley.ts';
import type { HomeStyle } from './architecture.ts';
import { canopyMass, canopyTree, meadowClump } from './vegetation.ts';
import { finishSurface, surface } from './surfaces.ts';
import { archedFrame, archedPanel } from './architecturalProfiles.ts';

// Faceted stone and soft crowns read as carved shapes from across the valley.
const boulder = new T.DodecahedronGeometry(1, 0);
const menhir = new T.OctahedronGeometry(1, 0);
const blob = canopyMass;
const prism = new T.ExtrudeGeometry(
  new T.Shape([new T.Vector2(-0.5, 0), new T.Vector2(0.5, 0), new T.Vector2(0, 1)]),
  { depth: 1, bevelEnabled: false },
).translate(0, 0, -0.5);
const stones = ['#8f8676', '#a79b85', '#7b716b', '#b7a98d'];
const bluffs = ['#a3957f6b', '#6c615a5e', '#c9b6935c'];
const blooms = ['#fff2a8', '#ffc9dc', '#ffae52', '#e2d0ff'];
// A dome that ends at its rim, and half a hoop standing over it as one rib.
const dome = new T.SphereGeometry(1, 20, 8, 0, tau, 0, Math.PI / 2);
const arch = new T.TorusGeometry(1, 0.03, 4, 20, Math.PI);
const roundFitting = new T.SphereGeometry(1, 12, 8);
for (const geometry of [boulder, menhir, prism, dome, arch, roundFitting]) geometry.userData.shared = true;
// Distant fittings deliberately use one contour at every size. This keeps a
// street of landmarks within its draw budget.
function ball(parent: T.Object3D, paint: Paint, x: number, y: number, z: number, w: number, h = w, d = w) {
  return shape(parent, roundFitting, paint, x, y, z, w, h, d);
}

function ground(centers: T.Vector3[], seed: number, vale: Valley, plan: Planting) {
  const size = vale.size;
  const { c, dab, random, wash, finish } = paper(2048, 2048, seed);
  const land = region(seed);
  c.fillStyle = wash(land.grass);
  c.fillRect(0, 0, 2048, 2048);
  c.translate(1024, 1024);
  c.scale(2048 / size, 2048 / size);
  for (const { x, z } of centers) {
    for (let i = 0; i < 24; i++)
      dab(
        i % 2 ? '#ffe67224' : '#97ca5126',
        x + random() * 15 - 7,
        z + random() * 20 - 10,
        3 + random() * 4,
        3 + random() * 5,
        random(),
      );
  }
  for (let i = 0; i < 28000; i++) {
    const r = Math.min(2, size / 90);
    dab(
      i % 2 ? '#fff79432' : '#14475624',
      (random() - 0.5) * size,
      (random() - 0.5) * size,
      (0.08 + random() * 0.45) * r,
      (0.035 + random() * 0.14) * r,
      random() - 0.5,
    );
  }
  // Brush the slopes along their contours, show the stone in the bluffs and leave the crests in the light.
  const { frame } = vale;
  for (let z = frame.north - 34; z < frame.south + 34; z += 1.7)
    for (let x = frame.west - 34; x < frame.east + 34; x += 1.7) {
      const px = x + random() * 1.4,
        pz = z + random() * 1.4;
      const high = vale.height(px, pz);
      if (high < 0.5) continue;
      const dx = vale.height(px + 0.8, pz) - vale.height(px - 0.8, pz),
        dz = vale.height(px, pz + 0.8) - vale.height(px, pz - 0.8);
      const slope = Math.hypot(dx, dz) / 1.6,
        along = Math.atan2(dx, -dz);
      if (slope > 0.75) dab(bluffs[Math.floor(random() * 3)]!, px, pz, 1.1 + random(), 0.3, along);
      else if (slope > 0.4) dab('#22383c20', px, pz, 2 + random(), 0.5, along);
      else if (slope < 0.14 && random() < 0.3) dab('#fff6b01e', px, pz, 2.4, 1.5, random());
    }
  // The sun stands in the south-west, so every crown rests on a pool of shade to its north-east.
  for (const { x, z, scale, form } of plan.plants) {
    const reach = scale * (form === 'shrub' ? 0.6 : 1.15);
    dab('#12302c2c', x + 0.42 * reach, z - 0.3 * reach, reach, 0.72 * reach, -0.5);
  }
  for (const { x, z, w, d } of plan.rocks) dab('#3d353338', x + 0.2 * w, z - 0.1 * d, w * 1.35, d * 1.1);
  for (const { x, z, scale, tone } of plan.drifts) {
    if (tone > 3) continue;
    for (let i = 0; i < 22; i++) {
      const a = random() * tau,
        d = Math.sqrt(random()) * 2.3 * scale;
      dab(
        i % 4 ? blooms[tone]! : '#fffbe2',
        x + Math.cos(a) * d,
        z + Math.sin(a) * d * 0.7,
        0.09 + random() * 0.1,
        0.07 + random() * 0.06,
      );
    }
  }
  const lanes = new Path2D();
  for (const [ax, az, bx, bz, cx, cz, dx, dz] of vale.lanes) {
    lanes.moveTo(ax, az);
    lanes.bezierCurveTo(bx, bz, cx, cz, dx, dz);
  }
  if (vale.use === 'preview') for (const { x, z } of centers) {
    for (const side of [-1, 1]) {
      lanes.moveTo(x, z);
      lanes.quadraticCurveTo(x + side * 1.8, z - 4, x + side * 4.25, z - 6.9);
      lanes.moveTo(x, z);
      lanes.bezierCurveTo(x - side * 0.3, z + 6, x + side * 2.4, z + 11, x + side * 4.25, z + 6.5);
    }
    for (const s of [-1, 1]) {
      for (const depth of [-8.4, 4.9]) {
        dab('#46393161', x + s * 4.3 + 0.5, z + depth, 2.85, 2.1, -0.06 * s);
        dab('#f5cc88', x + s * 3.3, z + depth + 3.65, 1.67, 1.24, 0.25 * s);
      }
    }
  }
  c.lineCap = 'round';
  function stroke(path: Path2D, width: number, color: string) {
    c.lineWidth = width;
    c.strokeStyle = color;
    c.stroke(path);
  }
  for (const [width, color] of [
    [1.86, '#829749'],
    [1.62, '#cb9a5a'],
    [1.45, '#f0c180'],
    [1.24, land.road],
  ] as const)
    stroke(lanes, width, color);
  if (vale.use === 'preview') for (const { x, z } of centers) {
    dab(land.road, x, z, 1.7, 1.5);
    for (let j = 0; j < 100; j++)
      dab(
        j % 2 ? '#fdf5b899' : '#a2674040',
        x + random() * 3 - 1.5,
        z + random() * 2 - 1,
        0.02 + random() * 0.14,
        0.076,
      );
  }
  const river = new Path2D();
  for (let z = -size / 2; z <= size / 2; z += 0.14) river.lineTo(stream(z), z);
  for (const [width, color] of [
    [6.2, '#549654'],
    [5.3, '#dcc681'],
    [4.93, '#936f4e'],
    [4.65, '#aff4c9'],
    [4.08, land.water[0]!],
    [3.5, land.water[1]!],
    [2.45, land.water[2]!],
  ] as const)
    stroke(river, width, color);
  for (let i = 0; i < 1000; i++) {
    const z = (random() - 0.5) * size;
    dab('#ceffec88', stream(z) + random() * 3.7 - 1.85, z, 0.04 + random() * 0.22, 0.034);
  }
  // Sandy coves widen the bank here and there, so the river is not one even ribbon.
  for (const { x, z, scale, tone } of plan.drifts) {
    if (tone < 4) continue;
    const side = Math.sign(x - stream(z));
    dab('#e3cf8d', x, z, 0.75, 1.1 * scale, 0.19 * side);
    dab('#f4e3a8', x - side * 0.16, z, 0.45, 0.8 * scale, 0.19 * side);
    for (let i = 0; i < 9; i++)
      dab(i % 2 ? '#8c7a66' : '#fff4c9', x + random() - 0.5, z + (random() - 0.5) * 2 * scale, 0.07, 0.05);
  }
  return finish(21);
}

export function landscape(centers: T.Vector3[], seed: number, use: LandscapeUse = 'agent-hub') {
  const scenery = new T.Group();
  scenery.name = use === 'agent-hub' ? 'agent-hub-garden' : 'landscape-preview';
  const vale = valley(centers, seed, use);
  const plan = planting(vale, centers, seed);
  shape(
    scenery,
    vale.surface,
    new T.MeshStandardMaterial({ map: ground(centers, seed, vale, plan), vertexColors: true, roughness: 0.96 }),
    0,
    0,
    0,
  );
  const land = region(seed);
  const bushes = new Map<number, T.MeshBasicMaterial>();
  function bush(tone: number) {
    const palette = land.crowns[tone]!;
    let material = bushes.get(palette);
    if (!material) {
      material = new T.MeshBasicMaterial({ map: leaves(foliage[palette]!), side: T.DoubleSide, alphaTest: 0.48 });
      bushes.set(palette, material);
    }
    return material;
  }
  const r = brush(seed);
  const distance = (plant: Plant) => Math.min(...centers.map(center =>
    (plant.x - center.x) ** 2 + (plant.z - center.z) ** 2));
  const closeTrees = new Set(plan.plants.filter(plant => plant.form !== 'shrub')
    .sort((a, b) => distance(a) - distance(b)).slice(0, 18));
  function tree({ x, y, z, scale, tone, form }: Plant) {
    const colors = foliage[land.crowns[tone]!]!;
    // Sink each trunk a little so it meets the slope on every side.
    const foot = y - 0.1 * scale;
    if (form === 'shrub') {
      shape(scenery, blob, colors[2]!, x, foot + 0.38 * scale, z, 0.62 * scale, 0.46 * scale, 0.58 * scale);
      shape(
        scenery,
        blob,
        colors[3]!,
        x - 0.34 * scale,
        foot + 0.52 * scale,
        z + 0.2 * scale,
        0.4 * scale,
        0.34 * scale,
        0.4 * scale,
      );
      return;
    }
    disc(scenery, '#734437', x, foot + 0.68 * scale, z, 0.156 * scale, 1.36 * scale);
    if (form === 'round') {
      shape(scenery, blob, colors[1]!, x, foot + 2 * scale, z, 1.05 * scale, 0.95 * scale, scale);
      shape(
        scenery,
        blob,
        colors[2]!,
        x + 0.45 * scale,
        foot + 2.4 * scale,
        z + 0.3 * scale,
        0.74 * scale,
        0.66 * scale,
        0.72 * scale,
      );
      shape(
        scenery,
        blob,
        colors[3]!,
        x - 0.4 * scale,
        foot + 2.72 * scale,
        z + 0.15 * scale,
        0.56 * scale,
        0.5 * scale,
        0.55 * scale,
      );
    } else if (form === 'spire') {
      shape(scenery, blob, colors[1]!, x, foot + 2.3 * scale, z, 0.52 * scale, 1.75 * scale, 0.52 * scale);
      shape(
        scenery,
        blob,
        colors[2]!,
        x - 0.1 * scale,
        foot + 2.95 * scale,
        z + 0.12 * scale,
        0.36 * scale,
        1.25 * scale,
        0.36 * scale,
      );
    } else if (land.tree === 1) {
      for (let j = 0; j < 3; j++)
        point(
          scenery,
          colors[j + 1]!,
          x,
          foot + (1.24 + j * 0.65) * scale,
          z,
          (1.32 - j * 0.25) * scale,
          1.94 * scale,
        );
    } else
      for (let j = 0; j < 4; j++) {
        const tuft = panel(
          scenery,
          bush(tone),
          x + (j === 3 ? 0 : Math.cos(j * 2.09) * 0.64 * scale),
          foot + (j === 3 ? 2.16 : 1.41 + r() * 0.3) * scale,
          z + (j === 3 ? 0 : Math.sin(j * 2.09) * 0.63 * scale),
          (land.tree === 2 ? 1.74 : 2.56) * scale,
          (land.tree === 2 ? 3.28 : 2.07) * scale,
        );
        tuft.rotation.x = -0.63;
        tuft.rotation.z = r() * 0.42 - 0.21;
      }
  }
  for (const plant of plan.plants) {
    if (!closeTrees.has(plant)) {
      tree(plant);
      continue;
    }
    const treeSeed = seed ^ Math.floor(plant.x * 971 + plant.z * 577);
    const flowering = plant.tone % 3 === 1;
    // Use the hub's high-detail blossom slots for the valley's native species.
    // Their tallest crown is 3.72 units, inside the existing three-unit planting at 0.8 scale.
    const native = use === 'agent-hub' && flowering && plant.form === 'native';
    const canopy = native
      ? streetTree(scenery, land.tree, treeSeed, foliage[land.crowns[plant.tone]!]!)
      : canopyTree(scenery, treeSeed, flowering ? 'blossom' : 'green');
    canopy.position.set(plant.x, plant.y - 0.1 * plant.scale, plant.z);
    canopy.scale.setScalar(plant.scale * (native ? 0.8 : 3));
  }
  for (const k of plan.rocks) {
    const stone = shape(scenery, k.standing ? menhir : boulder, stones[k.shade]!, k.x, k.y, k.z, k.w, k.h, k.d);
    stone.material = surface('stone');
    stone.rotation.set(k.lean, k.turn, k.lean * 0.6);
    if (k.moss && !k.standing)
      shape(scenery, blob, '#6f8a3e', k.x, k.y + k.h * 0.62, k.z, k.w * 0.62, k.h * 0.22, k.d * 0.62);
  }
  for (const [i, drift] of plan.drifts.filter(drift => drift.tone < 4).slice(0, 40).entries()) {
    const flowers = meadowClump(scenery, seed ^ (i + 1) * 1597);
    flowers.position.set(drift.x, vale.height(drift.x, drift.z), drift.z);
    flowers.scale.setScalar(drift.scale * 0.8);
  }
  for (const { x, z, scale, tone } of plan.reeds)
    for (let k = 0; k < 4; k++) {
      const rx = x + Math.cos(k * 2.1 + tone) * 0.24,
        rz = z + Math.sin(k * 2.1 + tone) * 0.3,
        tall = (0.75 + 0.22 * k) * scale;
      point(scenery, ['#6f9a4a', '#8fb04f', '#57864a'][(k + tone) % 3]!, rx, tall / 2, rz, 0.075, tall);
      if (k % 2) disc(scenery, '#7a4a2e', rx, tall * 0.84, rz, 0.055, 0.26 * scale);
    }
  for (const { x, z, scale, tone } of plan.pads) {
    for (let k = 0; k < 3; k++)
      disc(
        scenery,
        k % 2 ? '#4f9a5c' : '#67b06a',
        x + Math.cos(k * 2.2 + tone) * 0.3,
        0.03,
        z + Math.sin(k * 2.2 + tone) * 0.5,
        0.25 * scale * (1 - k * 0.18),
        0.03,
      );
    if (!tone) ball(scenery, '!#ffd9ea', x + 0.3, 0.1, z, 0.11);
  }
  for (const z of vale.crossings) {
    const bridge = group(scenery, stream(z), 0, z);
    bridge.rotation.y = 0.095;
    bridge.name = 'bridge';
    for (let j = -9; j <= 9; j++)
      box(bridge, j % 2 ? '#aa5538' : '#de9149', j * 0.335, 0.32 - j * j * 0.0034, 0, 0.326, 0.123, 1.96).name = 'plank';
    for (const s of [-1, 1]) {
      for (const x of [-2.8, 0, 2.8]) disc(bridge, '#854538', x, 0.46, s * 0.88, 0.1, 0.94);
      box(bridge, '#90472e', 0, 0.76, s * 0.88, 5.85, 0.114, 0.12).name = 'rail';
      for (let section = -2; section <= 2; section++) {
        const brace = box(bridge, '#854538', section * 1.12, 0.47, s * 0.88, 1.18, 0.065, 0.075);
        brace.rotation.z = (section % 2 ? 1 : -1) * 0.34;
        disc(bridge, '#493a32', section * 1.12, 0.77, s * 0.88, 0.025, 0.018);
      }
      post(bridge, 2.8 * s, s * 0.88, 1.24);
    }
    // Wooden joinery and dowels share the existing timber draw; the lantern
    // cages keep their metal finish and the panes retain their unlit paint.
    finishSurface(bridge, 'timber', mesh => mesh.material === surface('plaster'));
  }
  finishSurface(scenery, 'foliage', mesh => mesh.geometry === blob);
  batch(scenery);
  return scenery;
}

const cream = '#ffdd99',
  wood = '#683b30',
  cedar = '#a5553a',
  footing = '#8a6a5c',
  iron = '#4a3238',
  gold = '#f2b044',
  lit = '!#ffe6a1',
  ember = '!#ffac49';
const accents = ['#ff7768', '#ffd94e', '#ca8cc1', '#78d3b6'];
const styles = {
  mill: '#ca5331',
  glasshouse: '#43b5a8',
  library: '#a93e62',
  observatory: '#384477',
  forge: '#84443f',
  cottage: '#e08d37',
};

// A pitched roof over a room, with its gable to the street and its ridge running back.
function pitched(
  p: T.Object3D,
  tile: string,
  wall: string,
  y: number,
  width: number,
  rise: number,
  depth: number,
) {
  shape(p, prism, wall, 0, y, 0, width, rise, depth);
  const run = width / 2 + 0.22,
    slope = Math.atan2(rise, width / 2),
    drop = run * Math.tan(slope);
  for (const s of [-1, 1]) {
    const side = box(p, tile, (s * run) / 2, y + rise - drop / 2 + 0.07, 0, 1, 0.17, depth + 0.36);
    side.scale.x = Math.hypot(run, drop);
    side.rotation.z = -s * slope;
  }
  box(p, wood, 0, y + rise + 0.1, 0, 0.2, 0.18, depth + 0.44);
}

function doorway(p: T.Object3D, color: string, x: number, z: number) {
  archedPanel(p, color, x, 0.15, z - 0.04, 0.82, 1.8, 0.1);
  archedFrame(p, wood, x, 0.15, z + 0.015, 0.94, 1.86, 0.11);
  for (const seam of [-0.22, 0, 0.22]) box(p, wood, x + seam, 0.81, z + 0.069, 0.014, 1.22, 0.008);
  for (const y of [0.43, 0.89]) box(p, wood, x, y, z + 0.085, 0.68, 0.036, 0.022);
  ball(p, gold, x + 0.23, 0.82, z + 0.108, 0.033);
  ball(p, lit, x, 1.28, z + 0.1, 0.17, 0.17, 0.04);
}

function lamp(p: T.Object3D, x: number, y: number, z: number, size: number) {
  ball(p, wood, x, y, z, size * 1.22, size * 1.22, 0.07);
  ball(p, lit, x, y, z + 0.05, size, size, 0.06);
}

const builders: Record<HomeStyle, (g: T.Group, tile: string, accent: string) => void> = {
  // A round house under a tall thatched hat.
  cottage(g, tile, accent) {
    disc(g, footing, 0, 0.2, 0, 1.9, 0.4);
    disc(g, cream, 0, 1.4, 0, 1.78, 2.2);
    disc(g, wood, 0, 2.5, 0, 1.84, 0.14);
    for (let i = 0; i < 8; i++) {
      const a = (i + 0.5) * (tau / 8);
      box(g, cedar, 1.78 * Math.sin(a), 1.4, 1.78 * Math.cos(a), 0.15, 2.2, 0.15).rotation.y = a;
    }
    point(g, '#b9692d', 0, 2.95, 0, 2.6, 0.9);
    point(g, tile, 0, 4.1, 0, 2.2, 3.2);
    point(g, '#f3aa4d', 0, 4.95, 0, 1.12, 1.5);
    ball(g, gold, 0, 5.7, 0, 0.12);
    box(g, '#edc286', -1, 3.9, -0.55, 0.46, 1.5, 0.46);
    box(g, cedar, -1, 4.7, -0.55, 0.58, 0.14, 0.58);
    doorway(g, '#276963', 0, 1.76);
    for (const s of [-1, 1]) lamp(g, s * 1.13, 1.5, 1.4, 0.3);
    box(g, cream, 0, 3.1, 1.42, 0.7, 0.6, 0.5);
    shape(g, prism, '#b9692d', 0, 3.38, 1.42, 0.96, 0.44, 0.64);
    lamp(g, 0, 3.1, 1.68, 0.18);
    const pantry = group(g, 2.1, 0, -0.1);
    box(pantry, footing, 0, 0.15, 0, 1.2, 0.3, 1.4);
    box(pantry, '#f6cf94', 0, 0.85, 0, 1.1, 1.3, 1.3);
    pitched(pantry, '#b9692d', cream, 1.5, 1.1, 0.62, 1.3);
    lamp(pantry, 0, 0.95, 0.66, 0.24);
    for (let i = 0; i < 4; i++) {
      const a = -0.62 - i * 0.2;
      const x = 2.3 * Math.sin(a),
        z = 2.3 * Math.cos(a);
      shape(g, blob, i % 2 ? '#5d8f3c' : '#467a3d', x, 0.1, z, 0.3, 0.11, 0.3);
      ball(g, i % 2 ? accent : '#fff3a0', x, 0.17, z, 0.11, 0.06, 0.11);
    }
  },
  // A slim smock mill under a broad cap, with its sails turned to the street.
  mill(g, tile, accent) {
    disc(g, footing, 0, 0.2, 0, 1.64, 0.4);
    for (const [radius, base] of [
      [1.5, 0.3],
      [1.3, 1.6],
      [1.12, 2.8],
    ] as const) {
      disc(g, '#ffe6b0', 0, base + 0.65, 0, radius, 1.3);
      disc(g, wood, 0, base + 1.3, 0, radius + 0.06, 0.13);
    }
    disc(g, cedar, 0, 1.62, 0, 1.95, 0.1);
    for (let i = 0; i < 10; i++) {
      const a = (i * tau) / 10;
      disc(g, wood, 1.86 * Math.sin(a), 1.86, 1.86 * Math.cos(a), 0.05, 0.4);
    }
    disc(g, wood, 0, 4.08, 0, 1.52, 0.12);
    point(g, tile, 0, 4.9, 0, 1.5, 1.6);
    ball(g, gold, 0, 5.72, 0, 0.11);
    doorway(g, '#b93629', 0, 1.48);
    lamp(g, 0, 2.3, 1.29, 0.24);
    const sails = group(g, 0, 3.6, 1.3);
    sails.rotation.z = 0.35;
    disc(sails, wood, 0, 0, -0.06, 0.17, 0.4).rotation.x = Math.PI / 2;
    ball(sails, gold, 0, 0, 0.18, 0.15);
    for (let i = 0; i < 4; i++) {
      const blade = group(sails);
      blade.rotation.z = (i * tau) / 4;
      box(blade, wood, 0, 0.95, 0.1, 0.1, 1.9, 0.08);
      box(blade, '#fff9bc', 0.34, 1.15, 0.1, 0.6, 1.4, 0.05);
      for (const y of [0.55, 1.15, 1.75]) box(blade, cedar, 0.32, y, 0.13, 0.66, 0.06, 0.04);
    }
    for (const [x, z] of [
      [1.75, 1.75],
      [2.25, 1.3],
    ] as const)
      ball(g, '#e9be84', x, 0.3, z, 0.34, 0.3, 0.3);
    box(g, accent, 1.75, 0.56, 1.75, 0.2, 0.06, 0.34);
  },
  // A long, low smithy beside the tall stack that never goes cold.
  forge(g, tile, accent) {
    box(g, '#6e4c50', 0, 0.15, 0, 4.3, 0.3, 2.3);
    box(g, '#c38970', 0, 1.05, 0, 4.1, 1.5, 2.1);
    for (const s of [-1, 1]) box(g, '#895846', s * 2, 1.05, 1.02, 0.2, 1.5, 0.2);
    box(g, tile, 0, 1.86, 0, 4.5, 0.16, 2.5);
    box(g, iron, 0, 1.97, 0, 0.9, 0.08, 1.5);
    ball(g, ember, 0, 2, 0, 0.36, 0.05, 0.66);
    for (let i = 0; i < 6; i++) {
      const width = 0.74 - i * 0.04;
      box(g, i % 2 ? '#ae6254' : '#99594e', -1.85, 0.42 + i * 0.84, -0.5, width, 0.84, width);
    }
    box(g, iron, -1.85, 5.1, -0.5, 0.7, 0.14, 0.7);
    ball(g, ember, -1.85, 5.2, -0.5, 0.26, 0.16, 0.26);
    ball(g, iron, 0, 0.95, 1.05, 0.7, 0.66, 0.12);
    ball(g, ember, 0, 0.8, 1.1, 0.48, 0.4, 0.1);
    ball(g, '!#ffe08a', 0, 0.7, 1.14, 0.25, 0.22, 0.08);
    doorway(g, '#8f493a', -1.35, 1.05);
    box(g, '#3d3038', 1.35, 0.92, 1.03, 1, 1.1, 0.08);
    disc(g, wood, 1.35, 0.3, 1.5, 0.28, 0.6);
    box(g, '#8c8993', 1.35, 0.7, 1.5, 0.62, 0.2, 0.3);
    ball(g, '#3d3038', 2.2, 0.2, 1.45, 0.4, 0.22, 0.36);
    ball(g, accent, 2.12, 0.4, 1.45, 0.09);
  },
  // A tall reading hall under a pediment and a lantern, between two long wings.
  library(g, tile, accent) {
    box(g, '#3b3355', 0, 0.16, 0, 2.84, 0.32, 2.14);
    box(g, '#e9c08f', 0, 2.1, 0, 2.7, 3.6, 2);
    pitched(g, tile, '#d4a282', 3.9, 2.7, 0.62, 2);
    box(g, '#e9c08f', 0, 4.8, 0, 0.66, 0.74, 0.66);
    lamp(g, 0, 4.86, 0.33, 0.17);
    point(g, '#8c3352', 0, 5.44, 0, 0.56, 0.56);
    ball(g, gold, 0, 5.74, 0, 0.09);
    for (const s of [-1, 1]) {
      const wing = group(g, s * 1.95, 0, 0.1);
      box(wing, '#3b3355', 0, 0.16, 0, 1.3, 0.32, 1.9);
      box(wing, '#dcae86', 0, 0.85, 0, 1.2, 1.7, 1.8);
      box(wing, '#8c3352', 0, 1.8, 0, 1.44, 0.16, 2.05).rotation.z = -s * 0.22;
      lamp(wing, 0.1 * s, 1.02, 0.91, 0.3);
    }
    box(g, '#d8c3a0', 0, 0.1, 1.42, 1.7, 0.2, 0.84);
    doorway(g, '#546a83', 0, 1.02);
    for (const s of [-1, 1]) disc(g, '#fff0c8', s * 0.62, 1.05, 1.5, 0.13, 1.8);
    box(g, '#fff0c8', 0, 2.02, 1.42, 1.6, 0.2, 0.5);
    shape(g, prism, tile, 0, 2.12, 1.42, 1.7, 0.5, 0.5);
    lamp(g, 0, 3.3, 1.01, 0.42);
    for (const s of [-1, 1]) box(g, '#fff1c1', s * 0.17, 4.18, 1.03, 0.3, 0.34, 0.08).rotation.z = -s * 0.2;
    box(g, accent, 0, 4.16, 1.07, 0.06, 0.32, 0.06);
  },
  // A stone tower under a night-blue dome, with its glass on the sky.
  observatory(g, tile, accent) {
    disc(g, footing, 0, 0.2, 0, 1.68, 0.4);
    disc(g, '#dda381', 0, 1.6, 0, 1.5, 2.9);
    for (const y of [1.1, 2.1]) disc(g, '#c98f70', 0, y, 0, 1.53, 0.12);
    disc(g, '#2b2f55', 0, 3.1, 0, 1.76, 0.22);
    disc(g, gold, 0, 3.24, 0, 1.68, 0.1);
    shape(g, dome, tile, 0, 3.25, 0, 1.6, 1.45, 1.6);
    const scope = group(g, 0.6, 4.2, -0.35);
    scope.rotation.set(-0.45, 0, -0.8);
    disc(scope, gold, 0, 0.3, 0, 0.36, 2.1);
    for (const y of [-0.2, 1.4]) disc(scope, '#342953', 0, y, 0, 0.43, 0.28);
    ball(scope, '!#84ded7', 0, 1.55, 0, 0.36, 0.04, 0.36);
    for (let i = 0; i < 5; i++) {
      const a = -0.9 + i * 0.45;
      ball(g, i % 2 ? '!#ffe08a' : accent, 1.33 * Math.sin(a), 4.05, 1.33 * Math.cos(a), 0.09);
    }
    doorway(g, '#2b2f55', 0, 1.48);
    lamp(g, 0, 2.3, 1.47, 0.28);
    disc(g, cream, -1.7, 0.85, 0.55, 0.66, 1.7);
    point(g, '#774269', -1.7, 2.25, 0.55, 0.86, 1.1);
    ball(g, gold, -1.7, 2.82, 0.55, 0.1);
    lamp(g, -1.7, 1.05, 1.18, 0.2);
  },
  // A tall glass dome on a round wall, with the pear tree it shelters.
  glasshouse(g, tile, accent) {
    disc(g, footing, 0, 0.2, 0, 2.1, 0.4);
    disc(g, '#ffe5a5', 0, 1.2, 0, 1.98, 1.8);
    disc(g, '#237578', 0, 2.1, 0, 2.08, 0.16);
    shape(g, dome, tile, 0, 2.1, 0, 2, 2.4, 2);
    for (let i = 1; i < 4; i++)
      disc(g, '#f3e6ad', 0, 2.1 + 2.4 * Math.sin(i * 0.42), 0, 2.03 * Math.cos(i * 0.42), 0.06);
    for (let i = 0; i < 4; i++)
      shape(g, arch, '#f3e6ad', 0, 2.1, 0, 2.03, 2.43, 2.03).rotation.y = (i * tau) / 8;
    disc(g, '#237578', 0, 4.56, 0, 0.34, 0.22);
    point(g, gold, 0, 4.9, 0, 0.36, 0.5);
    for (const s of [-1, 1]) ball(g, '#6d973a', s * 0.16, 5.22, 0, 0.13, 0.34, 0.14).rotation.z = -s * 0.8;
    doorway(g, '#237578', 0, 1.96);
    for (const s of [-1, 1]) {
      lamp(g, s * 1.2, 1.3, 1.56, 0.3);
      disc(g, '#b84926', s * 1.05, 0.2, 2.2, 0.24, 0.36);
      ball(g, s < 0 ? accent : gold, s * 1.05, 0.56, 2.2, 0.26);
    }
    disc(g, wood, 1.8, 1.6, -1.3, 0.14, 3.2);
    shape(g, blob, '#27624f', 1.8, 3.5, -1.3, 1, 0.85, 0.95);
    shape(g, blob, '#508444', 1.5, 3.95, -1.15, 0.7, 0.6, 0.7);
    for (let i = 0; i < 5; i++) {
      const x = 1.8 - 0.8 * Math.cos(i * 1.3);
      ball(g, i % 2 ? gold : accent, x, 3.3 + 0.2 * (i % 3), -0.6 - 0.1 * i, 0.12, 0.15, 0.11);
    }
  },
};

// Each landmark stands on the ground it is given: a worn step, a few stones and what grows wild beside it.
function grounds(g: T.Group, pick: number, accent: string) {
  const r = brush(pick + 11);
  for (let i = 0; i < 3; i++)
    shape(
      g,
      boulder,
      i % 2 ? '#d9c39a' : '#c8b08a',
      (i - 1) * 0.16 * (pick % 2 ? 1 : -1),
      0.03,
      2.3 + i * 0.3,
      0.24,
      0.06,
      0.19,
    ).rotation.y = r() * tau;
  for (let i = 0; i < 6; i++) {
    const a = 1.2 + i * 0.78 + (r() - 0.5) * 0.5,
      d = 2.4 + r() * 0.3,
      size = 0.2 + r() * 0.12;
    const x = d * Math.sin(a),
      z = d * Math.cos(a);
    if (r() < 0.25) continue;
    if (r() < 0.35)
      shape(g, boulder, stones[i % 4]!, x, size * 0.4, z, size * 1.2, size * 0.8, size).rotation.y = a;
    else {
      shape(g, blob, i % 2 ? '#5d8f3c' : '#467a3d', x, size * 0.6, z, size * 1.3, size, size * 1.2);
      ball(g, i % 2 ? accent : '#fff3a0', x + size * 0.5, size * 1.3, z + size * 0.4, 0.09);
    }
  }
}

// A distant street keeps the silhouette of its landmark. The number of floors is never a score.
export function landmark(group: T.Group, style: HomeStyle, seed: number) {
  const pick = Math.abs(seed);
  const accent = accents[pick % accents.length]!;
  builders[style](group, styles[style], accent);
  grounds(group, pick, accent);
  if (pick % 2 && style !== 'glasshouse' && style !== 'cottage') {
    disc(group, wood, 1.55, 0.8, -2, 0.12, 1.6);
    point(group, '#2f6b4d', 1.55, 1.9, -2, 0.75, 2);
    point(group, '#43834e', 1.55, 2.7, -2, 0.55, 1.6);
  }
}
