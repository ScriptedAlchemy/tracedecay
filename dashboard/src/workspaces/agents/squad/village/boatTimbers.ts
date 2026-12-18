import * as T from 'three';
import { ball, box, disc, group, point, shape, tau, v } from './models.ts';
import { cagedLantern, ironRing, stavedBarrel } from './craftedProps.ts';

export const oak = '#854325', gold = '#e5a048', shadow = '#492837', hemp = '#d9aa6b';
const rod = new T.CylinderGeometry(0.94, 1, 1, 10, 1, true);
const cord = new T.CylinderGeometry(1, 1, 1, 8, 8, true);
const cordPositions = cord.getAttribute('position');
for (let i = 0; i < cordPositions.count; i++) {
  const angle = Math.atan2(cordPositions.getX(i), cordPositions.getZ(i));
  const radius = 0.91 + 0.09 * Math.cos(angle * 3 + cordPositions.getY(i) * tau * 4);
  cordPositions.setX(i, cordPositions.getX(i) * radius);
  cordPositions.setZ(i, cordPositions.getZ(i) * radius);
}
cord.computeVertexNormals();
rod.userData.shared = cord.userData.shared = true;
const up = v(0, 1, 0);
export function spar(parent: T.Object3D, color: string, a: T.Vector3, b: T.Vector3, radius: number) {
  const center = a.clone().lerp(b, 0.5);
  const mesh = shape(parent, color === hemp ? cord : rod, color, center.x, center.y, center.z, radius, a.distanceTo(b), radius);
  mesh.quaternion.setFromUnitVectors(up, b.clone().sub(a).normalize());
  return mesh;
}

const glow = '!#ffed99';
const sides = [-1, 1];

// One indexed mesh per assembly. Keep the grain, bevels and stitching in the shared
// geometry so adding a plank or seam doesn't add another draw to every boat.
export const painted = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.79, metalness: 0.025 });
painted.userData.shared = true;
export class BoatSurface {
  private vertices: number[] = [];
  private colors: number[] = [];
  private indices: number[] = [];
  private uv: number[] = [];

  grid(color: string, across: number, down: number,
    at: (u: number, t: number) => T.Vector3, reverse = false) {
    const ink = new T.Color(color);
    const start = this.vertices.length / 3;
    for (let j = 0; j <= down; j++) {
      for (let i = 0; i <= across; i++) {
        const p = at(i / across, j / down);
        this.vertices.push(p.x, p.y, p.z);
        this.colors.push(ink.r, ink.g, ink.b);
        this.uv.push(i / across, j / down);
        if (i === across || j === down) continue;
        const a = start + j * (across + 1) + i, b = a + across + 1;
        if (reverse) this.indices.push(a, b, a + 1, a + 1, b, b + 1);
        else this.indices.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
  }

  finish() {
    const geometry = new T.BufferGeometry();
    geometry.setAttribute('position', new T.Float32BufferAttribute(this.vertices, 3));
    geometry.setAttribute('color', new T.Float32BufferAttribute(this.colors, 3));
    geometry.setAttribute('uv', new T.Float32BufferAttribute(this.uv, 2));
    geometry.setIndex(this.indices);
    geometry.computeVertexNormals();
    return geometry;
  }
}

// From transom to stem. Each frame carries the half-beam and sheer of the rail.
const sheer = new T.CatmullRomCurve3([
  v(0, 0.62, -1.498), v(0.46, 0.6, -1.425), v(0.66, 0.53, -1.18),
  v(0.78, 0.45, -0.57), v(0.783, 0.43, 0.12), v(0.67, 0.455, 0.69),
  v(0.42, 0.546, 1.18), v(0, 0.714, 1.63),
], false, 'catmullrom', 0.54);
const frames = sheer.getPoints(28);
function strake(side: number, index: number, height: number, width: number, length: number) {
  const p = frames[index]!;
  return v(side * p.x * width, -0.235 + height * (p.y + 0.235), length * p.z);
}
const rail = (side: number, i: number) => strake(side, i, 1, 1, 1);
function deckPoint(side: number, i: number, u: number) {
  const p = rail(side, i);
  return v(p.x * 0.919 * u, 0.36 + Math.max(0, p.y - 0.48) * 0.55 + 0.045 * T.MathUtils.smoothstep(p.z, 0.535, 0.74) - 0.017 * u * u, p.z * 0.967);
}

function timberwork() {
  const hull = new BoatSurface(), deck = new BoatSurface();
  for (const side of sides) {
    let lower = (i: number) => strake(side, i, 0, 0.45, 0.8);
    function band(color: string, upper: (i: number) => T.Vector3) {
      hull.grid(color, 28, 1, (u, t) => (t ? upper : lower)(Math.round(u * 28)), side > 0);
      lower = upper;
    }
    hull.grid(shadow, 28, 1, (u, t) => strake(side, Math.round(u * 28), 0, 0.45 * t, 0.8), side > 0);
    band('#643234', i => strake(side, i, 0.32, 0.81, 0.938));
    for (const [n, color] of ['#8a432c', '#a7542b', '#ba6836', '#c57a40'].entries()) {
      const h = 0.32 + n * 0.13, w = 0.81 + (1 - (1 - n / 4) ** 2) * 0.17;
      const length = 0.938 + n * 0.013;
      band('#633327', i => strake(side, i, h + 0.02, w + 0.034, length + 0.007));
      band(color, i => strake(side, i, h + 0.13, w + 0.019, length + 0.013));
      // A fine planed ridge belongs to each overlapping strake, not to a
      // decorative line floating away from the curved hull.
      for (const vein of [0.045, 0.081]) hull.grid(n % 2 ? '#a75d34' : '#c88748', 28, 1, (u, t) => {
        const frame = Math.round(u * 28);
        return strake(side, frame, h + vein + 0.0035 * t + Math.sin(u * 18 + n) * 0.007,
          w + 0.033, length + 0.012);
      }, side > 0);
    }
    band(shadow, i => strake(side, i, 0.893, 1.023, 1));
    band(gold, i => strake(side, i, 0.93, 1.027, 1.003));
    band('#a65929', i => strake(side, i, 0.983, 1.036, 1.003));
    band('#ffd17b', i => strake(side, i, 1, 1.032, 1.003));
    band('#e69945', i => strake(side, i, 1, 0.919, 0.967));
    band(oak, i => deckPoint(side, i, 1));
    for (let n = 0; n < 5; n++) {
      for (const i of [9 + (n * 3) % 7, 17 + (n * 5) % 6]) {
        deck.grid('#9d542f', 1, 1, (u, t) => {
          const p = deckPoint(side, i, (n + u) / 5);
          p.y += 0.003;
          p.z += t * 0.012;
          return p;
        }, side > 0);
      }
      for (const seam of [false, true]) {
        const panel = ['#d99750', '#e4a45f', '#ce8445'][(n + side + 1) % 3]!;
        deck.grid(seam ? '#844324' : panel, 28, 1, (u, t) =>
          deckPoint(side, Math.round(28 * u), (n + (seam ? 0.95 + 0.05 * t : 0.95 * t)) / 5), side < 0);
      }
    }
  }
  return { hull: hull.finish(), deck: deck.finish() };
}
const timber = timberwork();
timber.hull.userData.shared = timber.deck.userData.shared = true;

function lantern(parent: T.Object3D, closed: boolean) {
  const lamp = group(parent, 0, 0.621, 1.492);
  lamp.name = 'bow-lamp';
  disc(lamp, oak, 0, 0.065, 0, 0.054, 0.226);
  cagedLantern(lamp, 0.26, !closed, shadow).position.y = 0.15;
}

function cabin(parent: T.Object3D, closed: boolean, accent: string) {
  const cabin = group(parent, 0, 0, -1.018);
  cabin.name = 'cabin';
  box(cabin, oak, 0, 0.474, 0, 0.99, 0.226, 0.52);
  box(cabin, shadow, 0, 0.636, 0, 0.952, 0.182, 0.501);
  for (const side of sides) {
    const eave = group(cabin, side * 0.265, 0.762, 0);
    eave.name = 'eave';
    eave.rotation.z = -0.104 * side;
    box(eave, accent, 0, 0, 0, 0.537, 0.068, 0.578);
    for (const z of [-0.272, 0.272]) box(eave, gold, 0, 0, z, 0.54, 0.081, 0.037);
    for (const z of [-0.1, 0.1]) box(eave, oak, 0, 0.034, z, 0.53, 0.022, 0.033);
    const window = group(cabin, side * 0.48, 0.622, 0);
    window.name = 'window';
    window.rotation.z = -side * Math.PI / 2;
    disc(window, gold, 0, 0, 0, 0.09, 0.036);
    disc(window, closed ? '#615256' : glow, 0, 0.021, 0, 0.066, 0.012);
    box(window, oak, 0, 0.03, 0, 0.015, 0.016, 0.135);
    const rim = ironRing(window, gold, 0, 0.036, 0, 0.079);
    rim.rotation.x = Math.PI / 2;
    for (const x of [0.1, 0.32]) {
      box(cabin, gold, side * x, 0.624, 0.256, 0.16, 0.13, 0.024);
      box(cabin, closed ? oak : glow, side * x, 0.624, 0.272, 0.13, 0.096, 0.015);
    }
  }
  for (let row = 0; row < 3; row++) for (const side of sides) {
    box(cabin, row % 2 ? '#a9673c' : '#995632', side * 0.488, 0.398 + row * 0.059, 0,
      0.014, 0.052, 0.493);
    for (const z of [-0.21, 0.21]) ball(cabin, gold, side * 0.499, 0.398 + row * 0.059, z, 0.009);
  }
  const chimney = group(cabin, -0.334, 0.745, -0.105);
  chimney.name = 'chimney';
  disc(chimney, '#713a32', 0, 0.089, 0, 0.068, 0.209);
  disc(chimney, gold, 0, 0.163, 0, 0.076, 0.035);
  point(chimney, shadow, 0, 0.218, 0, 0.113, 0.075);
}

function cargo(parent: T.Object3D, side: number) {
  const hold = group(parent, side * 0.435, 0.353, -0.482);
  hold.name = 'cargo';
  stavedBarrel(hold, '#ab5626', 0.32, 0.29);
  const crate = group(hold, -side * 0.863, 0.132, 0);
  crate.rotation.y = 0.14;
  box(crate, '#cb7739', 0, 0, 0, 0.39, 0.26, 0.35);
  for (const y of [-0.091, 0, 0.091]) box(crate, oak, 0, y, 0, 0.394, 0.012, 0.354);
  for (const x of sides) box(crate, hemp, 0.12 * x, 0, 0, 0.029, 0.272, 0.363);
  box(crate, shadow, 0, 0, 0, 0.397, 0.268, 0.026);
}

const coil = new T.TorusGeometry(1, 0.149, 4, 15);
coil.userData.shared = true;
export function boatHull(boat: T.Group, closed: boolean, accent: string, random: () => number, furnished = true) {
  const shell = group(boat);
  shell.name = 'hull';
  shape(shell, timber.hull, painted, 0, 0, 0);
  shape(boat, timber.deck, painted, 0, 0, 0).name = 'deck';
  const railings = group(shell);
  railings.name = 'taffrail';
  for (const side of sides) {
    for (let i = 0; i <= 10; i++) {
      const p = rail(side, i), top = p.clone().add(v(0, 0.236 - 0.009 * i, 0));
      if (i > 0 || side === 1) {
        spar(railings, oak, p, top, 0.022);
        if (i === 10 || i === 4 || i === 0) ball(railings, gold, top.x, top.y, top.z, 0.047);
      }
      if (i < 10) spar(railings, '#ce7532', top, rail(side, i + 1).add(v(0, 0.227 - 0.009 * i, 0)), 0.034);
    }
    for (const i of [6, 12, 18, 23]) {
      const p = strake(side, i, 0.851, 1.012, 0.998);
      ball(shell, gold, p.x, p.y, p.z, 0.024);
      for (const h of [0.4, 0.53, 0.66, 0.79]) {
        const nail = strake(side, i, h, 0.91 + h * 0.13, 0.969);
        ball(shell, '#513b35', nail.x, nail.y, nail.z, 0.008, 0.009, 0.009);
      }
    }
    const eye = strake(side, 14, 0.68, 0.995, 0.98);
    const badge = group(shell, eye.x, eye.y, eye.z);
    badge.name = 'brass-inlay';
    badge.rotation.z = -side * Math.PI / 2;
    disc(badge, gold, 0, 0, 0, 0.096, 0.031);
    disc(badge, shadow, 0, 0.018, 0, 0.075, 0.012);
    box(badge, '#ffcf70', 0, 0.028, 0, 0.085, 0.012, 0.085).rotation.y = Math.PI / 4;
    box(badge, accent, 0, 0.036, 0, 0.046, 0.01, 0.046).rotation.y = Math.PI / 4;
    for (const dir of sides) {
      for (let step = 0; step < 4; step++) {
        const scroll = (i: number) => strake(side, 14 + dir * i, 0.68 + 0.051 * Math.sin(i * 1.45), 0.995, 0.982);
        spar(shell, gold, scroll(step), scroll(step + 1), 0.011);
      }
    }
    const pin = rail(side, 18);
    disc(shell, oak, pin.x, pin.y + 0.034, pin.z, 0.038, 0.113);
    disc(shell, gold, pin.x, pin.y + 0.088, pin.z, 0.047, 0.027);
    const knot = pin.clone().add(v(0, 0.043, 0));
    const dip = rail(side, 14).add(v(0, 0.031, 0));
    spar(shell, hemp, rail(side, 10).add(v(0, 0.118, 0)), dip, 0.014);
    spar(shell, hemp, dip, knot, 0.014);
    const bow = rail(side, 25);
    spar(shell, oak, bow, bow.clone().add(v(0, 0.153, 0)), 0.036);
    ball(shell, gold, bow.x, bow.y + 0.154, bow.z, 0.044);
    const sag = rail(side, 22).add(v(0, 0.024, 0));
    spar(shell, hemp, knot, sag, 0.014);
    spar(shell, hemp, sag, bow.clone().add(v(0, 0.098, 0)), 0.014);
    for (let i = 25; i < 28; i++)
      spar(shell, gold, rail(side, i).add(v(0, 0.113, 0)), rail(side, i + 1).add(v(0, 0.113, 0)), 0.022);
  }
  spar(shell, oak, v(0, 0.01, 1.537), v(0, 0.846, 1.637), 0.043);
  ball(shell, gold, 0, 0.848, 1.637, 0.055);
  const rudder = group(shell, 0, 0.07, -1.4);
  rudder.name = 'stern-rudder';
  box(rudder, oak, 0, 0, 0, 0.055, 0.45, 0.18);
  box(rudder, '#a66a38', 0, -0.12, -0.04, 0.063, 0.18, 0.19);
  for (const y of [-0.12, 0.17]) box(rudder, shadow, 0, y, 0.05, 0.067, 0.025, 0.1);
  if (furnished) {
    cabin(boat, closed, accent);
    cargo(boat, random() < 0.5 ? -1 : 1);
  }
  lantern(boat, closed);
  const mooring = group(boat, -0.32, 0.422, 0.809);
  mooring.name = 'mooring';
  mooring.rotation.y = random() * tau;
  disc(mooring, oak, 0, 0.039, 0, 0.045, 0.145);
  disc(mooring, gold, 0, 0.105, 0, 0.06, 0.034);
  for (const r of [0.073, 0.108, 0.142])
    shape(mooring, coil, hemp, 0, 0, 0, r).rotation.x = Math.PI / 2;
  spar(mooring, hemp, v(0.026, 0, 0.063), v(0.161, -0.012, 0.082), 0.015);
}
