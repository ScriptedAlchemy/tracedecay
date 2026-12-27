import * as T from 'three';
import { batch, beam, box, disc, group, lathe, point, shape, tau, v } from './models.ts';
import { characterBall as ball, buckle, clothPanel, expressiveEye, eyelid, feather,
  pointedEar, ring, satchel, sprig, stitches, strap } from './characterParts.ts';
import { finishSurface } from './surfaces.ts';

const cream = '#f5e8ce', gold = '#d7ac59', thread = '#ceb68a', leather = '#805034', darkLeather = '#523627';
export const residentStyles = [
  ['#ce642b', '#cfac5a', '#8e4125', '#496749'],
  ['#ac8151', '#79963e', '#795232', '#9c8656'],
  ['#f2e9d6', '#d7b754', '#d8bfa4', '#637f4c'],
  ['#86603c', '#d6a950', '#513d31', '#494573'],
] as const;
const mouthCurve = new T.TorusGeometry(0.065, 0.011, 6, 20, Math.PI);

function shirtDepth(x: number, y: number) {
  const belly = 0.344 * Math.sqrt(Math.max(0, 1 - (x / 0.443) ** 2 - ((y - 0.704) / 0.46) ** 2));
  const chest = 0.012 + 0.258 * Math.sqrt(Math.max(0, 1 - (x / 0.285) ** 2 - ((y - 1.023) / 0.193) ** 2));
  return Math.max(belly, chest);
}

// Tailoring follows the actual chest volume. The top opens into a V and the
// outside recedes around the armhole; it cannot read as a straight hanging card.
function sewnProfile(apron: boolean) {
  const columns = 12, rows = 16, layerSize = (columns + 1) * (rows + 1);
  const positions: number[] = [], uv: number[] = [], indices: number[] = [];
  for (let layer = 0; layer < 2; layer++) for (let row = 0; row <= rows; row++) {
    const t = row / rows;
    for (let column = 0; column <= columns; column++) {
      const u = column / columns;
      let x: number, y: number, z: number;
      if (apron) {
        const across = (u - 0.5) * 2;
        x = across * (0.41 - 0.06 * t);
        y = 0.3 + 0.34 * t + 0.012 * across * across * (1 - t);
        z = 0.37 * Math.sqrt(1 - (across * 0.88) ** 2) + 0.009 * Math.cos(across * Math.PI * 3);
      } else {
        const neckline = 0.027 + 0.163 * T.MathUtils.smoothstep(t, 0.4, 1);
        const armhole = 0.355 + 0.062 * Math.sin(Math.PI * t) - 0.085 * t * t;
        x = T.MathUtils.lerp(neckline, armhole, u);
        y = 0.635 + t * 0.48 - 0.025 * Math.sin(Math.PI * u) * (1 - t) ** 4;
        z = shirtDepth(x, y) + 0.024 + 0.003 * Math.cos(u * Math.PI * 4) * (1 - t);
      }
      positions.push(x, y, z + (layer ? -0.01 : 0.01)); uv.push(u, t);
      if (column < columns && row < rows) {
        const a = layer * layerSize + row * (columns + 1) + column, b = a + columns + 1;
        if (layer) indices.push(a, b, a + 1, b, b + 1, a + 1);
        else indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
  }
  const perimeter: number[] = [];
  for (let x = 0; x <= columns; x++) perimeter.push(x);
  for (let y = 1; y <= rows; y++) perimeter.push(y * (columns + 1) + columns);
  for (let x = columns - 1; x >= 0; x--) perimeter.push(rows * (columns + 1) + x);
  for (let y = rows - 1; y > 0; y--) perimeter.push(y * (columns + 1));
  for (let i = 0; i < perimeter.length; i++) {
    const a = perimeter[i]!, b = perimeter[(i + 1) % perimeter.length]!;
    indices.push(a, a + layerSize, b, b, a + layerSize, b + layerSize);
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices); geometry.computeVertexNormals(); geometry.userData.shared = true;
  return geometry;
}
const fittedVest = sewnProfile(false), wrappedApron = sewnProfile(true);
const leftVest = fittedVest.clone().scale(-1, 1, 1);
const leftIndex = leftVest.index!;
for (let i = 0; i < leftIndex.count; i += 3) {
  const second = leftIndex.getX(i + 1);
  leftIndex.setX(i + 1, leftIndex.getX(i + 2)); leftIndex.setX(i + 2, second);
}
leftVest.computeVertexNormals(); leftVest.userData.shared = true;

// Continuous bent sections meet exactly at the colour boundary of the tail.
const tailCurve = new T.CatmullRomCurve3([v(0, 0, -0.04), v(-0.32, 0.04, -0.2),
  v(-0.75, 0.18, -0.16), v(-1.02, 0.52, -0.05), v(-1.02, 0.82, 0.02)]);
function tailGeometry(from: number, to: number) {
  const rows = 20, sides = 14, positions: number[] = [], uv: number[] = [], indices: number[] = [];
  const frame = tailCurve.computeFrenetFrames(100, false);
  for (let row = 0; row <= rows; row++) {
    const t = from + (to - from) * row / rows, center = tailCurve.getPoint(t);
    const radius = 0.006 + 0.29 * Math.sin(Math.PI * t) ** 0.75, at = Math.min(100, Math.round(t * 100));
    for (let side = 0; side <= sides; side++) {
      const a = side / sides * tau, p = center.clone().addScaledVector(frame.normals[at]!, radius * Math.cos(a))
        .addScaledVector(frame.binormals[at]!, radius * Math.sin(a) * 0.86);
      positions.push(p.x, p.y, p.z); uv.push(side / sides, t);
      if (row < rows && side < sides) {
        const a = row * (sides + 1) + side, b = a + sides + 1;
        indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geometry.setIndex(indices); geometry.computeVertexNormals(); return geometry;
}
const tailBase = tailGeometry(0, 0.71), tailTip = tailGeometry(0.71, 1);
for (const geometry of [mouthCurve, tailBase, tailTip]) geometry.userData.shared = true;

function owlHat(head: T.Group) {
  const cap = group(head, 0, 0.48, -0.04); cap.name = 'hat'; cap.rotation.z = -0.13;
  lathe(cap, '#373553', [[0.42, -0.02], [0.76, -0.035], [0.87, 0], [0.85, 0.055], [0.72, 0.068], [0.42, 0.035]]).scale.z = 0.83;
  const crown = lathe(cap, '#504b80', [[0.58, 0.02], [0.57, 0.1], [0.51, 0.23], [0.39, 0.46],
    [0.29, 0.69], [0.16, 0.88], [0.075, 0.99], [0.025, 1.03], [0, 1.04]]);
  const points = crown.geometry.getAttribute('position');
  for (let i = 0; i < points.count; i++) {
    const y = points.getY(i); points.setX(i, points.getX(i) + 0.52 * y * y); points.setY(i, y - 0.32 * y ** 4);
  }
  crown.geometry.computeVertexNormals();
  lathe(cap, '#896a42', [[0.583, 0.082], [0.552, 0.17], [0.529, 0.215]]);
  for (const y of [0.09, 0.2]) lathe(cap, gold, [[0.578 - (y - 0.09) * 0.45, y], [0.575 - (y - 0.09) * 0.45, y + 0.012]]);
  buckle(cap, gold, 0.03, 0.15, 0.563, 0.16, 0.13);
  const stars = [v(-0.22, 0.32, 0.43), v(0.04, 0.44, 0.36), v(-0.015, 0.62, 0.28), v(0.21, 0.73, 0.19)];
  for (let i = 0; i < stars.length; i++) {
    const p = stars[i]!; ball(cap, gold, p.x, p.y, p.z, 0.015, 0.04, 0.012); ball(cap, gold, p.x, p.y, p.z, 0.038, 0.013, 0.012);
    if (i) beam(cap, '#bc9454', stars[i - 1]!, p, 0.005);
  }
  beam(cap, gold, v(0.52, 0.73), v(0.54, 0.58), 0.015);
  for (let i = -2; i <= 2; i++) feather(cap, '#d3ae60', 0.54 + i * 0.017, 0.55, 0.01, 0.025, 0.1, 0.018).rotation.z = i * 0.11;
  finishSurface(cap, 'fabric'); finishSurface(cap, 'metal', part => part.userData.tint === gold);
}

export function residentFeet(root: T.Group, kind: number) {
  for (const side of [-1, 1]) {
    const pivot = group(root, side * 0.245, 0.167, 0.103);
    pivot.name = side < 0 ? 'left-foot' : 'right-foot';
    // The live/replay pose owns this established pivot height. Species-specific
    // sole clearance belongs inside it so a pose cannot lower talons or roots.
    const foot = group(pivot, 0, kind === 3 ? 0.013 : kind === 1 ? 0.004 : 0.001);
    if (kind === 0) {
      disc(foot, darkLeather, 0, -0.138, 0.03, 0.174, 0.06).scale.z = 0.248;
      ball(foot, leather, 0, -0.017, 0.045, 0.177, 0.128, 0.24);
      disc(foot, '#72472f', 0, 0.102, -0.025, 0.145, 0.26); disc(foot, leather, 0, 0.217, -0.025, 0.163, 0.065);
      for (let i = 0; i < 3; i++) for (const sign of [-1, 1]) {
        const y = 0.035 + i * 0.058; ball(foot, gold, sign * 0.057, y, 0.12, 0.014);
        beam(foot, thread, v(sign * 0.059, y, 0.13), v(-sign * 0.059, y + 0.04, 0.132), 0.007);
      }
      stitches(foot, thread, v(-0.126, -0.07, 0.205), v(0.126, -0.07, 0.205), 8, 0.004);
      finishSurface(foot, 'leather'); finishSurface(foot, 'metal', part => part.userData.tint === gold);
    } else if (kind === 1) {
      disc(foot, '#896440', 0, 0.07, -0.04, 0.13, 0.25);
      for (let i = -1; i <= 1; i++) {
        beam(foot, '#b48c58', v(i * 0.07, -0.035, 0.01), v(i * 0.11, -0.12, 0.23 - Math.abs(i) * 0.03), 0.046);
        ball(foot, '#795637', i * 0.11, -0.112, 0.23 - Math.abs(i) * 0.03, 0.047, 0.048, 0.064);
      }
      finishSurface(foot, 'timber');
    } else if (kind === 2) {
      ball(foot, cream, 0, 0, 0.01, 0.195, 0.168, 0.29);
      for (let i = -1; i <= 1; i++) {
        ball(foot, '#eee1c7', i * 0.098, -0.034, 0.22, 0.069, 0.083, 0.095);
        feather(foot, '#fff3d9', i * 0.073, 0.12, 0.07, 0.085, 0.2, 0.05).rotation.x = 1;
      }
      finishSurface(foot, 'fur');
    } else {
      disc(foot, '#a68148', 0, 0.015, -0.025, 0.09, 0.23);
      for (let i = -1; i <= 1; i++) {
        beam(foot, '#b99152', v(0, -0.06), v(i * 0.1, -0.12, 0.2 - Math.abs(i) * 0.025), 0.045);
        feather(foot, '#473e31', i * 0.1, -0.09, 0.24 - Math.abs(i) * 0.025, 0.05, 0.14, 0.04).rotation.x = 1.85;
        feather(foot, '#b88a55', i * 0.07, 0.15, 0.04, 0.11, 0.2, 0.06);
      }
    }
    batch(foot);
  }
}

export function residentCostume(body: T.Group, kind: number, cloth: string, accent: string) {
  const shirt = group(body);
  const torso = kind === 1 ? '#ad8857' : cream;
  ball(shirt, torso, 0, 0.704, 0, 0.443, 0.46, 0.344); ball(shirt, torso, 0, 1.023, 0.012, 0.285, 0.193, 0.258);
  for (const side of [-1, 1]) feather(shirt, kind === 1 ? '#829546' : '#fff1d6', side * 0.135, 1.011, 0.279,
    0.23, 0.27, 0.08).rotation.z = side * 0.54;
  if (kind === 1) for (let i = -2; i <= 2; i++) {
    const x = i * 0.135;
    beam(shirt, '#795b39', v(x, 0.42, -0.29), v(x + 0.025, 0.91, -0.31), 0.009);
    beam(shirt, '#d0ac75', v(x + 0.021, 0.47, -0.295), v(x + 0.049, 0.9, -0.306), 0.006);
  }
  finishSurface(shirt, kind === 1 ? 'timber' : 'fabric');
  if (kind === 1) finishSurface(shirt, 'foliage', part => part.userData.tint === '#829546');
  const vest = group(body); vest.name = kind === 1 ? 'apron' : kind === 3 ? 'mantle' : 'waistcoat';
  if (kind === 0) {
    for (const side of [-1, 1]) {
      shape(vest, side < 0 ? leftVest : fittedVest, cloth, 0, 0, 0);
      const motif = sprig(vest, '#c2b177', side * 0.23, 0.865, 0.318, 0.175);
      motif.rotation.set(-0.13, side * 0.49, -side * 0.12);
      for (let i = 0; i < 11; i++) {
        const t = i / 10, y = 0.65 + t * 0.446;
        const x = 0.04 + 0.163 * T.MathUtils.smoothstep((y - 0.635) / 0.48, 0.4, 1);
        beam(vest, '#a8b080', v(side * x, y, shirtDepth(x, y) + 0.037),
          v(side * (x + 0.002), y + 0.015, shirtDepth(x, y + 0.015) + 0.037), 0.004);
      }
      ball(vest, cloth, side * 0.2, 0.355, 0.015, 0.18, 0.15, 0.213);
    }
    for (let i = 0; i < 3; i++) {
      const y = 0.735 + i * 0.094;
      const x = 0.06 + 0.163 * T.MathUtils.smoothstep((y - 0.635) / 0.48, 0.4, 1);
      ball(vest, gold, x, y, shirtDepth(x, y) + 0.044, 0.025, 0.027, 0.011);
      ball(vest, '#a17a39', x, y, shirtDepth(x, y) + 0.055, 0.008, 0.01, 0.004);
    }
    clothPanel(vest, cloth, 0, 0.87, -0.335, 0.63, 0.49, -0.23);
  } else if (kind === 1) {
    clothPanel(vest, cloth, 0, 0.62, 0.3, 0.67, 0.7, 0.27);
    for (const side of [-1, 1]) {
      strap(vest, '#7b653d', v(side * 0.2, 0.83, 0.32), v(side * 0.27, 1.04, 0.16), 0.07, thread);
      stitches(vest, thread, v(side * 0.29, 0.32, 0.36), v(side * 0.23, 0.84, 0.38), 13, 0.007);
    }
    box(vest, '#a99565', 0, 0.5, 0.398, 0.4, 0.22, 0.025);
    stitches(vest, '#e4d3a4', v(-0.18, 0.595, 0.419), v(0.18, 0.595, 0.419), 9, 0.005); sprig(vest, '#556f37', 0, 0.76, 0.434, 0.17);
  } else {
    for (const side of [-1, 1]) {
      const panel = clothPanel(vest, cloth, side * (kind === 3 ? 0.27 : 0.23), 0.742, 0.343,
        kind === 3 ? 0.43 : 0.32, kind === 2 ? 0.89 : 0.71, 0.3);
      panel.rotation.set(-0.04, side * (kind === 3 ? 0.57 : 0.37), kind === 3 ? -side * 0.19 : 0);
      feather(vest, kind === 3 ? '#6a6288' : '#738254', side * 0.14, 0.946, 0.34, 0.16, 0.32, 0.06).rotation.z = -side * 0.24;
      stitches(vest, '#a6ad78', v(side * 0.09, 0.43, 0.402), v(side * 0.11, 0.83, 0.407), 11, 0.005);
      sprig(vest, '#c2b177', side * 0.27, kind === 2 ? 0.4 : 0.52, 0.405, 0.2).rotation.z = -side * 0.13;
      for (let i = 0; i < 3; i++) ball(vest, gold, side * 0.078, 0.715 + i * 0.073, 0.411, 0.018);
    }
    clothPanel(vest, cloth, 0, 0.69, -0.345, kind === 3 ? 0.91 : 0.68, kind === 2 ? 0.79 : 0.61, -0.75);
  }
  finishSurface(vest, 'fabric');
  if (kind === 0) {
    const apron = group(body); apron.name = 'apron'; shape(apron, wrappedApron, leather, 0, 0, 0);
    clothPanel(apron, '#996443', 0, 0.449, 0.387, 0.39, 0.19, 0.1);
    stitches(apron, '#d0ac7b', v(-0.16, 0.53, 0.405), v(0.16, 0.53, 0.405), 10, 0.0045);
    for (let i = 0; i < 18; i++) {
      const x = -0.36 + i * 0.04, next = x + 0.023;
      const z = (at: number) => 0.37 * Math.sqrt(1 - (at / 0.41 * 0.88) ** 2) + 0.018;
      beam(apron, thread, v(x, 0.323, z(x)), v(next, 0.323, z(next)), 0.0045);
    }
    sprig(apron, '#c6a46d', 0.24, 0.43, 0.335, 0.12).rotation.y = 0.5;
    finishSurface(apron, 'leather');
    const tools = group(body, -0.35, 0.6, 0.27);
    beam(tools, '#d3a252', v(-0.03, -0.12), v(-0.03, 0.18), 0.018); point(tools, '#3b3430', -0.03, 0.2, 0, 0.018, 0.04);
    ring(tools, gold, 0.07, -0.08, 0.02, 0.075); beam(tools, gold, v(0.07, -0.1, 0.02), v(0.07, -0.22, 0.02), 0.012);
    box(tools, gold, 0.09, -0.21, 0.02, 0.045, 0.022, 0.02);
  }
  const belt = group(body);
  lathe(belt, darkLeather, [[0.433, 0.6], [0.435, 0.623], [0.419, 0.686], [0.413, 0.69]]).scale.z = 0.87;
  buckle(belt, gold, 0, 0.647, 0.398, 0.145, 0.108); finishSurface(belt, 'leather');
  if (kind === 2 || kind === 3) {
    const knot = group(body, 0, 1.017, 0.326);
    for (const side of [-1, 1]) feather(knot, accent, side * 0.095, -0.012, 0, 0.14, 0.23, 0.09).rotation.z = side * 1.03;
    ball(knot, accent, 0, 0, 0.035, 0.065, 0.055, 0.05);
    feather(knot, accent, 0.035, -0.14, 0.015, 0.09, 0.2, 0.07).rotation.z = 0.16; finishSurface(knot, 'fabric');
  }
  const bag = satchel(body, 0.32, 0.29, 0.13, kind === 3 ? '#74513b' : '#9b653e', gold);
  bag.position.set(0.445, 0.58, -0.035); bag.rotation.y = 0.66;
  const shoulder = group(body);
  strap(shoulder, leather, v(-0.25, 1.04, 0.17), v(0.43, 0.65, 0.31), 0.058, thread);
  strap(shoulder, leather, v(-0.25, 1.04, -0.15), v(0.45, 0.65, -0.19), 0.058, thread);
  finishSurface(shoulder, 'leather'); finishSurface(body, 'metal', part => part.userData.tint === gold);
}

export function residentArms(paws: T.Group, kind: number, skin: string) {
  for (const side of [-1, 1]) {
    const arm = group(paws, side * 0.43, 0.02, -0.1);
    arm.name = side < 0 ? 'left-arm' : 'right-arm'; arm.rotation.z = side * 0.19;
    if (kind === 3) {
      ball(arm, '#76523b', side * 0.03, 0, -0.06, 0.18, 0.29, 0.15);
      for (let layer = 0; layer < 3; layer++) for (let i = 0; i < 3; i++) feather(arm,
        (i + layer) % 2 ? '#aa8050' : '#78523a', side * (0.02 + i * 0.06), 0.07 - layer * 0.12,
        0.06 + layer * 0.02, 0.13, 0.32, 0.09).rotation.z = Math.PI - side * (0.1 + i * 0.19);
      finishSurface(arm, 'fur');
    } else if (kind === 1) {
      beam(arm, '#95683f', v(0, 0.25, -0.03), v(side * 0.07, -0.13, 0.08), 0.075);
      for (let i = -1; i <= 1; i++) beam(arm, '#b38c59', v(side * 0.06, -0.12, 0.08), v(side * 0.08 + i * 0.045, -0.27, 0.14), 0.027);
      feather(arm, '#7d9641', -side * 0.04, 0.08, 0.05, 0.17, 0.23, 0.05).rotation.z = side * 0.95;
      finishSurface(arm, 'timber'); finishSurface(arm, 'foliage', part => part.userData.tint === '#7d9641');
    } else {
      const sleeve = group(arm); ball(sleeve, cream, 0, 0.09, -0.04, 0.157, 0.237, 0.15);
      disc(sleeve, '#dac6a3', side * 0.023, -0.064, 0.018, 0.157, 0.077).rotation.z = side * 0.1;
      disc(sleeve, '#fff0d3', side * 0.025, -0.09, 0.024, 0.16, 0.032);
      for (let i = -1; i <= 1; i++) beam(sleeve, '#d7c5a5', v(i * 0.053, 0.21, 0.088), v(i * 0.049 + side * 0.02, -0.02, 0.143), 0.005);
      finishSurface(sleeve, 'fabric');
      const paw = group(arm, side * 0.03, -0.17, 0.071); ball(paw, kind === 0 ? '#653c29' : skin, 0, 0, 0, 0.108, 0.133, 0.113);
      for (let i = -1; i <= 1; i++) ball(paw, kind === 0 ? '#805035' : cream, i * 0.05, -0.067, 0.074, 0.035, 0.058, 0.046);
      ball(paw, kind === 0 ? '#805035' : cream, -side * 0.091, 0.006, 0.065, 0.043, 0.065, 0.049); finishSurface(paw, 'fur');
    }
  }
}

export function residentHead(head: T.Group, ears: T.Group, tail: T.Group, eyes: T.Group,
  kind: number, skin: string, shade: string) {
  const fur = group(head); fur.name = kind === 1 ? 'bark-face' : 'fur';
  if (kind === 0) {
    ball(fur, skin, 0, 0.035, -0.015, 0.658, 0.574, 0.515);
    ball(fur, cream, 0, -0.241, 0.54, 0.265, 0.145, 0.33);
    ball(fur, skin, 0, -0.131, 0.57, 0.235, 0.12, 0.287).rotation.x = 0.16;
    for (const side of [-1, 1]) {
      ball(fur, cream, side * 0.332, -0.19, 0.3, 0.3, 0.207, 0.19).rotation.z = side * 0.24;
      for (let i = 0; i < 4; i++) feather(fur, i % 2 ? '#f2debb' : cream, side * (0.49 + i * 0.043),
        -0.22 + i * 0.062, 0.315 - i * 0.024, 0.145, 0.265 - i * 0.02, 0.12).rotation.z = -side * (1.8 - i * 0.19);
      const ear = group(ears, side * 0.43, 0.18, -0.035); ear.name = 'ear'; ear.rotation.set(-0.08, side * 0.18, -side * 0.28);
      pointedEar(ear, '#643c2b', 0, 0.105, -0.025, 0.46, 0.77, 0.21); pointedEar(ear, skin, 0, 0.035, 0.025, 0.44, 0.65, 0.2);
      pointedEar(ear, '#f4d7b5', 0, 0.065, 0.133, 0.31, 0.49, 0.075); pointedEar(ear, '#d8947c', 0, 0.035, 0.171, 0.2, 0.36, 0.022);
      for (let i = 0; i < 3; i++) feather(ear, cream, (i - 1) * 0.065, -0.13 + Math.abs(i - 1) * 0.02,
        0.177, 0.075, 0.19, 0.04).rotation.z = (i - 1) * -0.35;
    }
    shape(tail, tailBase, skin, 0, 0, 0); shape(tail, tailTip, cream, 0, 0, 0);
    for (let i = 0; i < 5; i++) feather(tail, i < 2 ? skin : cream, -0.84 - i * 0.043,
      0.35 + i * 0.083, 0.17, 0.16, 0.29, 0.11).rotation.z = -0.58 + i * 0.08;
  } else if (kind === 1) {
    ball(fur, '#825a37', 0, 0.015, -0.04, 0.63, 0.593, 0.439); ball(fur, '#bd9866', 0, -0.016, 0.345, 0.54, 0.5, 0.18);
    for (let i = -3; i <= 3; i++) {
      const x = i * 0.16, y = Math.sqrt(Math.max(0, 1 - (i / 3.6) ** 2)) * 0.48;
      feather(fur, i % 2 ? '#9c7448' : '#d0ad77', x, -0.1, 0.14, 0.15, y * 1.7, 0.18).rotation.y = i * 0.17;
      if (Math.abs(i) > 1) beam(fur, '#735333', v(x, -0.3, 0.29), v(x - 0.035, 0.18, 0.37), 0.009);
    }
    for (let i = 0; i < 9; i++) {
      const a = i * tau / 9; feather(ears, i % 2 ? '#6a8b3c' : '#93a951', Math.cos(a) * 0.39, 0.045,
        Math.sin(a) * 0.27, 0.36, 0.5, 0.11).rotation.set(Math.sin(a) * 0.6, a + Math.PI / 2, -Math.cos(a) * 0.65);
    }
    for (const side of [-1, 1]) {
      beam(ears, '#536a35', v(side * 0.04, 0.1), v(side * 0.2, 0.45, 0.02), 0.027);
      const leaf = group(ears, side * 0.35, 0.5, 0.025); leaf.rotation.z = -side * 0.88;
      feather(leaf, side < 0 ? '#86a541' : '#a9b958', 0, 0, 0, 0.36, 0.61, 0.12);
      beam(leaf, '#d4d78c', v(0, -0.23, 0.037), v(0.035, 0.21, 0.067), 0.009);
      for (let i = 0; i < 3; i++) for (const s of [-1, 1]) beam(leaf, '#bbc973', v(0, -0.12 + i * 0.115, 0.05),
        v(s * (0.12 - i * 0.025), -0.045 + i * 0.115, 0.05), 0.005);
    }
    beam(ears, '#6a7e39', v(0, 0.08), v(0, 0.69), 0.024);
    for (let i = 0; i < 5; i++) feather(ears, '#c4bb6a', Math.sin(i * tau / 5) * 0.052, 0.65,
      Math.cos(i * tau / 5) * 0.052, 0.09, 0.21, 0.07).rotation.z = -Math.sin(i * tau / 5) * 0.38;
    finishSurface(ears, 'foliage'); finishSurface(fur, 'timber');
  } else if (kind === 2) {
    ball(fur, skin, 0, 0.02, 0, 0.614, 0.602, 0.511);
    for (const side of [-1, 1]) {
      ball(fur, cream, side * 0.24, -0.21, 0.381, 0.34, 0.26, 0.22); ball(fur, '#fff0da', side * 0.114, -0.163, 0.522, 0.145, 0.119, 0.16);
      for (let i = 0; i < 3; i++) feather(fur, '#f9efd9', side * (0.46 + i * 0.03), -0.19 + i * 0.075,
        0.285, 0.13, 0.23, 0.09).rotation.z = -side * (1.55 - i * 0.15);
      const ear = group(ears, side * 0.3, 0.44, -0.04); ear.name = 'ear'; ear.rotation.z = side < 0 ? 0.17 : -0.32;
      ball(ear, skin, 0, 0.03, 0, 0.172, 0.68, 0.145).name = side < 0 ? 'ear-shell-left' : 'ear-shell-right';
      ball(ear, '#d7a49a', 0, 0.055, 0.087, 0.112, 0.54, 0.064);
      ball(ear, '#efc2b5', 0.013, 0.07, 0.113, 0.071, 0.465, 0.035); feather(ear, '#fff1db', 0, -0.4, 0.13, 0.15, 0.31, 0.05);
    }
    for (let i = 0; i < 7; i++) {
      const a = i * tau / 7; ball(tail, i % 2 ? '#e4d6bd' : cream, -0.33 + Math.sin(a) * 0.12, Math.cos(a) * 0.12, -0.07, 0.15, 0.17, 0.17);
    }
  } else {
    ball(fur, skin, 0, 0.035, -0.016, 0.68, 0.603, 0.49);
    for (const side of [-1, 1]) {
      ball(fur, '#d5b98b', side * 0.272, -0.028, 0.374, 0.34, 0.411, 0.15);
      for (let i = 0; i < 15; i++) {
        const a = i * tau / 15; feather(fur, i % 3 ? '#ead8b4' : '#c7a877', side * 0.272 + Math.sin(a) * 0.26,
          -0.028 + Math.cos(a) * 0.326, 0.453, 0.113, 0.234, 0.064).rotation.z = -a;
      }
      for (let i = 0; i < 4; i++) feather(fur, i % 2 ? '#a88250' : shade, side * (0.57 + i * 0.013),
        0.18 - i * 0.14, 0.15, 0.18, 0.28, 0.12).rotation.z = -side * (0.55 + i * 0.25);
      feather(fur, '#e7d1a6', side * 0.27, 0.278, 0.503, 0.22, 0.36, 0.075).rotation.z = side * 1.05;
    }
    for (let i = 0; i < 3; i++) feather(tail, i % 2 ? shade : skin, (i - 1) * 0.11, 0, -0.16, 0.16, 0.45, 0.09).rotation.x = -0.85;
    owlHat(head);
  }
  if (kind !== 1) { finishSurface(fur, 'fur'); finishSurface(ears, 'fur'); finishSurface(tail, 'fur'); }
  const depth = [0.495, 0.518, 0.479, 0.52][kind]!, eyeX = kind === 1 ? 0.235 : 0.27;
  for (const side of [-1, 1]) {
    expressiveEye(eyes, side * eyeX, 0.035, depth, kind === 3 ? 0.129 : 0.098,
      kind === 1 ? '#513c28' : '#a67131').rotation.y = side * 0.12;
    eyelid(head, kind === 1 ? '#8e6a43' : shade, side * eyeX, 0.078, depth + 0.015,
      kind === 3 ? 0.31 : 0.265, kind === 3 ? 0.33 : 0.29);
    feather(head, kind === 3 ? '#dec397' : kind === 2 ? '#d0bb9c' : skin, side * eyeX,
      0.226, depth - 0.035, 0.07, 0.23, 0.04).rotation.z = side * 1.35;
    if (kind === 3) {
      ring(head, gold, side * 0.28, 0.025, 0.67, 0.44, 0.45, 0.32);
      beam(head, gold, v(side * 0.49, 0.035, 0.65), v(side * 0.61, 0.05, 0.18), 0.012);
    } else {
      ball(head, kind === 1 ? '#b18258' : '#dca391', side * 0.405, -0.139, depth - 0.025, 0.084, 0.037, 0.025);
      if (kind !== 1) for (let i = 0; i < 3; i++) ball(head, '#79634f', side * (0.18 + i * 0.061), -0.21 + (i % 2) * 0.035,
        kind === 0 ? 0.646 - i * 0.032 : 0.539 - i * 0.025, 0.008);
    }
  }
  if (kind === 3) {
    beam(head, gold, v(-0.06, 0.035, 0.676), v(0.06, 0.035, 0.676), 0.017);
    feather(head, '#bf8b3b', 0, -0.155, 0.572, 0.18, 0.27, 0.24).rotation.z = Math.PI;
    ball(head, '#e4ba65', 0, -0.08, 0.628, 0.067, 0.043, 0.045);
  } else {
    const noseDepth = kind === 0 ? 0.874 : kind === 1 ? 0.534 : 0.66;
    pointedEar(head, kind === 2 ? '#c78e82' : kind === 1 ? '#967046' : '!#30232a', 0, kind === 0 ? -0.158 : -0.12,
      noseDepth, kind === 0 ? 0.18 : 0.11, 0.09, 0.065).rotation.z = Math.PI;
    ball(head, '!#fff8dc', -0.025, kind === 0 ? -0.137 : -0.103, noseDepth + 0.039, 0.019, 0.008, 0.007);
    beam(head, kind === 1 ? '#745237' : '#6c4d43', v(0, -0.17, noseDepth - 0.01), v(0, -0.224, noseDepth - 0.016), 0.009);
    for (const side of [-1, 1]) shape(head, mouthCurve, kind === 1 ? '#745237' : '#6c4d43', side * 0.06,
      -0.217, noseDepth - 0.026).rotation.z = Math.PI;
  }
  finishSurface(head, 'metal', part => part.userData.tint === gold);
}
