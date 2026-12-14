import * as T from 'three';
import { railing, stoneCourses } from './estateFacade.ts';
import { ball, beam, bevelBox, box, disc, group, lathe, point, shape, tau, v } from './models.ts';
import { brush } from './paint.ts';
import { finishSurface } from './surfaces.ts';
import { archedFrame, archedPanel, archStones, curvedBracket } from './architecturalProfiles.ts';
import { clay, tiledGable } from './roofTiles.ts';

const cream = '#f1ddb2',
  ashlar = '#d9c7a0',
  stone = '#b3aa9b',
  royal = '#2c3a8f',
  navy = '#1f2766',
  gold = '#eab84a',
  brass = '#c98f35',
  wood = '#5b3424',
  glow = '!#ffc65e',
  iron = '#eef2e4',
  sage = '#5d8c74';

const meridian = new T.TorusGeometry(1, 0.022, 4, 18, Math.PI / 2);
const hoop = new T.TorusGeometry(1, 0.025, 4, 48);
const vault = new T.CylinderGeometry(1, 1, 1, 18, 1, true, 0, Math.PI).rotateZ(Math.PI / 2);
const archGlass = new T.CircleGeometry(1, 18, 0, Math.PI);
const archRib = new T.TorusGeometry(1, 0.03, 4, 18, Math.PI);
const observatoryDome = new T.LatheGeometry(Array.from({ length: 13 }, (_, i) => {
  const angle = i * Math.PI / 24;
  return new T.Vector2(1.52 * Math.cos(angle), 3.03 + 1.52 * Math.sin(angle));
}), 32, 0.3, tau - 0.6);
const porchGable = new T.ExtrudeGeometry(new T.Shape([
  new T.Vector2(-0.5, 0), new T.Vector2(0.5, 0), new T.Vector2(0, 1),
]), { depth: 1, bevelEnabled: false }).translate(0, 0, -0.5);
for (const geometry of [meridian, hoop, vault, archGlass, archRib, observatoryDome, porchGable])
  geometry.userData.shared = true;

function arched(p: T.Object3D, x: number, y: number, z: number, w: number, h: number, frame: string) {
  const win = group(p, x, y, z);
  const r = w / 2, lintel = h / 2;
  archedPanel(win, '#46392d', 0, -lintel, -0.05, w + 0.08, h + r + 0.04, 0.07);
  archStones(win, 0, lintel, -0.075, r + 0.115, 0.18, 0.225,
    [ashlar, cream, '#cdb48f'], 11);
  for (const s of [-1, 1]) {
    box(win, ashlar, s * (r + 0.11), 0, 0, 0.12, h, 0.21);
    box(win, cream, s * (r + 0.11), lintel, 0.03, 0.19, 0.095, 0.24);
  }
  archedFrame(win, frame, 0, -lintel - 0.04, 0.006, w + 0.12, h + r + 0.1, 0.12);
  archedPanel(win, glow, 0, -lintel, 0.031, w, h + r, 0.012);
  for (const a of [-Math.PI / 4, 0, Math.PI / 4]) {
    box(win, frame, r * Math.sin(a) / 2, lintel + r * Math.cos(a) / 2, 0.115, 0.027, r, 0.03).rotation.z = -a;
  }
  box(win, frame, 0, lintel, 0.115, w + 0.04, 0.05, 0.04);
  box(win, stone, 0, -lintel - 0.07, 0.02, w + 0.29, 0.1, 0.2);
  box(win, cream, 0, -lintel, 0.04, w + 0.4, 0.075, 0.28);
  return win;
}

function star(p: T.Object3D, at: T.Vector3, size: number) {
  const s = group(p, at.x, at.y, at.z);
  s.quaternion.setFromUnitVectors(v(0, 0, 1), at.clone().normalize());
  for (const a of [0, Math.PI / 2]) {
    const ray = group(s);
    ray.rotation.z = a;
    ray.scale.set(size * 0.22, size, 1);
    box(ray, '!#ffdb76', 0, 0, 0, 0.71, 0.71, 0.014).rotation.z = Math.PI / 4;
  }
  box(s, '!#fff7bf', 0, 0, 0.008, size * 0.26, size * 0.26, 0.016).rotation.z = Math.PI / 4;
}

export function springObservatory(parent: T.Group) {
  const o = group(parent);
  o.name = 'spring-observatory';
  function surface(fallback: string, paint: (c: CanvasRenderingContext2D) => void,
    finish: T.MeshStandardMaterialParameters = {}) {
    if (typeof document === 'undefined') return fallback;
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 256;
    const c = canvas.getContext('2d');
    if (!c) return fallback;
    paint(c);
    const map = new T.CanvasTexture(canvas);
    map.colorSpace = T.SRGBColorSpace;
    return new T.MeshStandardMaterial({ map, roughness: 0.88, metalness: 0, ...finish });
  }
  const masonry = surface(cream, (c) => {
    const chip = brush(17);
    const stones = ['#dfbf94', '#ebd0a4', '#f2dcb2', '#e6c99e', '#d9b994'];
    c.fillStyle = '#b08970';
    c.fillRect(0, 0, 1024, 256);
    for (let row = 0; row < 10; row++) {
      const y = row * 25.6;
      for (let x = row % 2 ? -26 : 0; x < 1024;) {
        const w = 36 + chip() * 36;
        c.fillStyle = stones[Math.floor(chip() * stones.length)]!;
        c.fillRect(x, y, w - 1.3, 24);
        c.fillStyle = '#fff6d57a';
        c.fillRect(x + 1, y, w - 3, 1.8);
        c.fillStyle = '#83533544';
        c.fillRect(x, y + 22, w - 1, 2);
        for (let n = 0; n < 12; n++) c.fillRect(x + chip() * (w - 4), y + chip() * 23, 1 + chip() * 3, 1);
        x += w;
      }
    }
    const shade = c.createLinearGradient(0, 0, 0, 256);
    shade.addColorStop(0, '#602e26ad');
    shade.addColorStop(0.18, '#602e2600');
    shade.addColorStop(0.8, '#602e2600');
    shade.addColorStop(1, '#77453575');
    c.fillStyle = shade;
    c.fillRect(0, 0, 1024, 256);
  });
  lathe(o, '#967667', [[0, 0], [1.8, 0], [1.8, 0.14], [1.74, 0.19], [1.74, 0.3], [1.65, 0.34], [0, 0.34]]);
  lathe(o, masonry, [[1.62, 0.33], [1.62, 2.4]]);
  const courses = group(o);
  courses.name = 'tower-masonry';
  for (let row = 0; row < 9; row++) for (let column = 0; column < 32; column++) {
    const angle = (column + (row % 2) * 0.5) * tau / 32;
    const stone = bevelBox(courses, ['#dbc6a2', '#e6d3b1', '#cbb797', '#e2cba6'][(row * 3 + column) % 4]!,
      Math.sin(angle) * 1.618, 0.45 + row * 0.216, Math.cos(angle) * 1.618, 0.304, 0.205, 0.05);
    stone.rotation.y = angle;
  }
  finishSurface(courses, 'stone');
  lathe(o, navy, [[1.6, 2.19], [1.73, 2.22], [1.73, 2.27], [1.64, 2.39], [1.6, 2.39]]);
  lathe(o, brass, [[1.6, 2.37], [1.68, 2.38], [1.68, 2.42], [0, 2.42]]);
  lathe(o, ashlar, [[1.64, 2.41], [1.64, 2.92]]);
  lathe(o, gold, [[0, 2.86], [1.7, 2.86], [1.8, 2.93], [1.8, 3.04], [0, 3.04]]);
  railing(o, 1.74, 3.01, brass, 24);
  const dome = 1.52,
    base = 3.03;
  const night = surface(royal, (c) => {
    const dust = brush(7);
    const sky = c.createLinearGradient(0, 0, 0, 256);
    sky.addColorStop(0, '#171634');
    sky.addColorStop(0.4, '#414a95');
    sky.addColorStop(0.78, '#242968');
    sky.addColorStop(1, '#141332');
    c.fillStyle = sky;
    c.fillRect(0, 0, 1024, 256);
    for (let i = 0; i < 2400; i++) {
      c.fillStyle = i % 2 ? '#919bf319' : '#100d3619';
      c.beginPath();
      c.ellipse(dust() * 1024, dust() * 256, 3 + dust() * 12, 1 + dust() * 4, -0.42, 0, tau);
      c.fill();
    }
    for (let i = 0; i < 520; i++) {
      c.fillStyle = i % 5 ? '#fff1c587' : '#fff5b7';
      c.fillRect(dust() * 1024, 32 + dust() * 220, 1.5, 1.5);
    }
    for (let x = 64; x < 1024; x += 128) {
      c.fillStyle = '#120d36a1';
      c.fillRect(x - 6, 0, 12, 256);
      c.fillStyle = '#e7ac57';
      for (let y = 30; y < 256; y += 16) c.fillRect(x + 4, y, 2, 2);
    }
  }, { roughness: 0.45, metalness: 0.25 });
  shape(o, observatoryDome, night, 0, 0, 0).name = 'observatory-dome';

  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    const bay = group(o);
    bay.rotation.y = a;
    if (i === 0) {
      const door = arched(bay, 0, 0.98, 1.6, 0.72, 1.24, wood);
      door.name = 'door';
      for (const s of [-1, 1]) {
        box(door, '#985636', s * 0.18, 0, 0.1, 0.34, 1.16, 0.03);
        for (const y of [-0.31, 0.31]) {
          box(door, '#74391e', s * 0.18, y, 0.115, 0.25, 0.44, 0.018);
          box(door, brass, s * 0.25, y, 0.13, 0.23, 0.045, 0.03);
        }
        ball(door, gold, s * 0.07, 0, 0.15, 0.04);
      }
      box(door, stone, 0, -0.91, 0.32, 1.32, 0.14, 0.36);
      box(door, ashlar, 0, -0.78, 0.23, 1.2, 0.13, 0.24);
      star(group(door, 0, 1.1, 0.17), v(0, 0, 0.001), 0.15);
    } else {
      const win = arched(bay, 0, 1.25, 1.6, 0.54, 0.87, wood);
      box(win, '!#ffa342', 0, 0, 0.105, 0.54, 0.87, 0.012);
      box(win, '!#ffe695', 0, 0, 0.115, 0.47, 0.79, 0.01);
      box(win, wood, 0, 0, 0.13, 0.04, 0.87, 0.035);
      box(win, wood, 0, 0, 0.13, 0.54, 0.04, 0.035);
    }
    const pier = group(o);
    pier.rotation.y = a + tau / 16;
    box(pier, '#d2ab82', 0, 1.25, 1.6, 0.16, 1.91, 0.16);
    box(pier, ashlar, 0, 0.46, 1.62, 0.25, 0.29, 0.22);
    box(pier, cream, 0, 2.13, 1.62, 0.26, 0.13, 0.21);
    box(pier, brass, 0, 2.66, 1.64, 0.1, 0.1, 0.05).rotation.z = Math.PI / 4;
    disc(bay, wood, 0, 2.64, 1.63, 0.2, 0.08).rotation.x = Math.PI / 2;
    disc(bay, glow, 0, 2.64, 1.68, 0.155, 0.03).rotation.x = Math.PI / 2;
    box(bay, wood, 0, 2.64, 1.7, 0.035, 0.34, 0.035);
    box(bay, wood, 0, 2.64, 1.7, 0.34, 0.035, 0.035);
  }

  const cap = group(o, 0, base, 0);
  cap.name = 'cap';
  for (let i = 0; i < 40; i++) {
    const a = i * tau / 40;
    ball(cap, brass, Math.sin(a) * 1.79, -0.044, Math.cos(a) * 1.79, 0.026, 0.026, 0.018).rotation.y = a;
  }
  for (let i = 0; i < 8; i++) {
    const rib = group(cap);
    rib.rotation.y = (i * tau) / 8 + tau / 16;
    shape(rib, meridian, gold, 0, 0, 0, dome + 0.01, dome + 0.01, dome + 0.01);
    for (const angle of [0.22, 0.62, 1.02])
      ball(rib, brass, (dome + 0.02) * Math.cos(angle), (dome + 0.02) * Math.sin(angle), 0,
        0.027, 0.027, 0.018);
  }
  shape(cap, hoop, brass, 0, 0.07, 0, dome).rotation.x = Math.PI / 2;
  const shutter = group(cap);
  shutter.name = 'sliding-dome-shutter';
  for (const side of [-1, 1]) {
    const edge = group(shutter);
    edge.rotation.y = side * 0.3 - Math.PI / 2;
    shape(edge, meridian, '#a26e2e', 0, 0, 0, dome + 0.036, dome + 0.036, 1.6);
    shape(edge, meridian, gold, 0, 0, 0.018, dome + 0.013, dome + 0.013, 0.9);
    for (let i = 0; i < 6; i++) {
      const a = (i + 0.4) * Math.PI / 12;
      ball(edge, brass, (dome + 0.02) * Math.cos(a), (dome + 0.02) * Math.sin(a), 0.04, 0.022);
    }
  }

  const sky = brush(7);
  const ray = (lat: number, lon: number, r = dome + 0.015) =>
    v(r * Math.cos(lat) * Math.sin(lon), r * Math.sin(lat), r * Math.cos(lat) * Math.cos(lon));
  for (let panel = 0; panel < 8; panel++) {
    for (let row = 0; row < 3; row++) {
      const lon = panel * tau / 8 + (sky() - 0.5) * 0.48;
      const lat = 0.18 + row * 0.34 + sky() * 0.2;
      const size = 0.11 + sky() * 0.12;
      if (panel === 7 || (panel === 0 && row < 2) || (panel === 6 && row === 1)) continue;
      star(cap, ray(lat, lon), size);
    }
  }
  const plough = [
    [0.47, -1.46], [0.58, -1.03], [0.35, -0.84], [0.52, -0.56],
    [0.74, -0.24], [0.46, 0.07], [0.21, -0.21], [0.52, -0.56],
  ] as const;
  plough.forEach(([lat, lon], i) => {
    if (i < plough.length - 1) star(cap, ray(lat, lon), i % 2 ? 0.22 : 0.16);
    const next = plough[i + 1];
    if (next) beam(cap, '!#ffcc63', ray(lat, lon, dome + 0.03), ray(next[0], next[1], dome + 0.03), 0.009);
  });

  const scope = group(cap, 0, 1.04, 0.86);
  scope.name = 'telescope';
  scope.quaternion.setFromUnitVectors(v(0, 1, 0), v(0, 0.56, 0.83).normalize());
  ball(scope, '#15142e', 0, 0, 0, 0.42, 0.52, 0.42);
  disc(scope, '#814626', 0, 0.36, 0, 0.33, 0.18);
  disc(scope, gold, 0, 0.46, 0, 0.345, 0.055);
  disc(scope, royal, 0, 0.8, 0, 0.215, 0.72);
  for (const y of [0.54, 0.98]) {
    disc(scope, brass, 0, y, 0, 0.255, 0.095);
    disc(scope, '#ffe291', 0, y + 0.05, 0, 0.258, 0.024);
    for (let i = 0; i < 10; i++) {
      const a = i * tau / 10;
      ball(scope, gold, Math.sin(a) * 0.258, y, Math.cos(a) * 0.258, 0.018);
    }
  }
  disc(scope, brass, 0, 1.21, 0, 0.287, 0.26);
  disc(scope, gold, 0, 1.13, 0, 0.31, 0.055);
  lathe(scope, '#ffd575', [[0.28, 1.3], [0.31, 1.32], [0.31, 1.4], [0.24, 1.4], [0.24, 1.33]]);
  disc(scope, '#4f2f24', 0, 1.34, 0, 0.25, 0.018);
  ball(scope, '#419fd2', 0, 1.345, 0, 0.217, 0.055, 0.217);
  ball(scope, '!#ddffff', 0.074, 1.39, 0.065, 0.057, 0.014, 0.031);

  disc(o, gold, 0, base + dome + 0.04, 0, 0.2, 0.08);
  disc(o, royal, 0, base + dome + 0.14, 0, 0.14, 0.14);
  point(o, gold, 0, base + dome + 0.48, 0, 0.1, 0.55);
  ball(o, gold, 0, base + dome + 0.8, 0, 0.07);
  star(group(o, 0, base + dome + 0.95, 0), v(0, 0, 0.001), 0.2);
  finishSurface(o, 'metal', mesh => [royal, navy, gold, brass, '#ffe291', '#ffd575'].includes(mesh.userData.tint));
  finishSurface(o, 'stone', mesh => [stone, ashlar, cream, '#967667', '#936347', '#d2ab82'].includes(mesh.userData.tint));
  finishSurface(o, 'timber', mesh => [wood, '#985636', '#74391e', '#814626'].includes(mesh.userData.tint));
}

export function springGlasshouse(parent: T.Group) {
  const g = group(parent, 0, 0, -0.42);
  g.name = 'spring-glasshouse';
  const size = 64,
    pixels = new Uint8Array(size * size * 4),
    frost = brush(11);
  const panes = Array.from({ length: 64 }, () => frost());
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const pane = panes[(x >> 3) + (y >> 3) * 8]!;
      const glint = Math.max(0, 1 - Math.abs(((x + y * 0.6 + pane * 6) % 24) - 6) / 1.8) * (pane > 0.35 ? 1 : 0.3);
      const at = (x + y * size) * 4;
      pixels[at] = Math.min(255, 178 + pane * 40 + glint * 77);
      pixels[at + 1] = Math.min(255, 222 + pane * 18 + glint * 33);
      pixels[at + 2] = Math.min(255, 208 + pane * 24 + glint * 47);
      pixels[at + 3] = Math.min(255, 120 + pane * 50 + glint * 135);
    }
  const sheen = new T.DataTexture(pixels, size, size);
  sheen.wrapS = sheen.wrapT = T.RepeatWrapping;
  sheen.repeat.set(2, 2);
  sheen.colorSpace = T.SRGBColorSpace;
  sheen.magFilter = T.LinearFilter;
  sheen.minFilter = T.LinearMipmapLinearFilter;
  sheen.generateMipmaps = sheen.needsUpdate = true;
  const glass = new T.MeshPhysicalMaterial({
    color: '#f0f8ea', map: sheen, roughness: 0.17, metalness: 0, emissive: '#2a2412',
    clearcoat: 0.8, clearcoatRoughness: 0.12, ior: 1.46,
    transparent: true, opacity: 0.62, depthWrite: false, side: T.DoubleSide,
  });
  const gilt = new T.MeshStandardMaterial({ color: gold, roughness: 0.36, metalness: 0.5, emissive: '#2e1c04' });
  const tracery = new T.TorusGeometry(1, 0.16, 4, 12, Math.PI);
  const ring = new T.TorusGeometry(1, 0.22, 4, 14);
  const drum = new T.CylinderGeometry(1, 1, 1, 8, 1, true);
  const spine = new T.TorusGeometry(1, 0.05, 4, 14, Math.PI / 2);
  const ivory = '#f4e7c6';
  const w = 3.92,
    half = 1.0,
    sill = 0.5,
    eave = 1.55,
    rise = 0.82,
    ridge = eave + rise,
    n = 11,
    bay = w / (n - 1);

  box(g, stone, 0, sill / 2, 0, w - 0.08, sill, 2 * half - 0.08);
  stoneCourses(g, w, 2 * half, sill - 0.04, 0.02, [stone, '#c7bca8', '#a69a85']);
  box(g, '#e8e0cf', 0, sill + 0.03, 0, w + 0.08, 0.06, 2 * half + 0.08);
  box(g, '#9d9485', 0, 0.06, 0, w + 0.06, 0.12, 2 * half + 0.06);
  box(g, '#c98d62', 0, sill + 0.065, 0, w - 0.3, 0.012, 0.5);
  box(g, glass, 0, (sill + eave) / 2 + 0.03, 0, w - 0.04, eave - sill - 0.06, 2 * half - 0.04);
  shape(g, vault, glass, 0, eave, 0, w - 0.04, rise, half - 0.02);
  for (const s of [-1, 1]) {
    for (const x of [-1.55, -0.85, 0.85, 1.55]) box(g, '#a49b8b', x, sill / 2 + 0.02, s * (half + 0.005), 0.5, 0.24, 0.02);
    box(g, gilt, 0, sill + 0.07, s * (half + 0.045), w + 0.08, 0.02, 0.012);
    const end = group(g, s * (w / 2 - 0.02), eave, 0);
    end.rotation.y = (s * Math.PI) / 2;
    shape(end, archGlass, glass, 0, 0, 0, half, rise, 1);
    for (let i = -2; i <= 2; i++) {
      const x = (i * half) / 2.5;
      const top = rise * Math.sqrt(1 - (x / half) ** 2);
      box(end, ivory, x, top / 2, 0.01, 0.035, top, 0.04);
    }
    shape(end, tracery, gilt, 0, 0, 0.03, 0.34, 0.3, 0.2);
    shape(end, ring, gilt, 0, 0.52, 0.03, 0.1, 0.1, 0.2);
  }

  for (let i = 0; i < n; i++) {
    const x = -w / 2 + i * bay;
    const rib = group(g, x, eave, 0);
    rib.rotation.y = Math.PI / 2;
    shape(rib, archRib, ivory, 0, 0, 0, half, rise, 1.4);
    for (const s of [-1, 1]) {
      box(g, ivory, x, (sill + eave) / 2, s * half, 0.05, eave - sill, 0.05);
      if (i < n - 1) shape(g, tracery, ivory, x + bay / 2, eave - 0.2, s * half, bay / 2 - 0.02, 0.16, 0.3);
    }
  }
  for (const s of [-1, 1]) {
    for (const y of [sill + 0.06, 0.98, eave]) box(g, ivory, 0, y, s * half, w, 0.04, 0.05);
    box(g, gilt, 0, eave + 0.03, s * (half + 0.03), w + 0.04, 0.05, 0.04);
    for (const a of [0.55, 1.05]) box(g, ivory, 0, eave + rise * Math.sin(a), s * half * Math.cos(a), w, 0.03, 0.03);
    for (const z of [-half, half]) box(g, ivory, s * (w / 2), (sill + eave) / 2, z, 0.06, eave - sill, 0.06);
    for (let i = 1; i < 3; i++) box(g, ivory, s * (w / 2), (sill + eave) / 2, -half + (i * 2 * half) / 3, 0.04, eave - sill, 0.04);
    box(g, ivory, s * (w / 2), 0.98, 0, 0.04, 0.04, 2 * half);
    box(g, ivory, s * (w / 4 + 0.3), ridge, 0, w / 2 - 0.6, 0.05, 0.07);
    disc(g, ivory, s * (w / 2 - 0.05), ridge + 0.03, 0, 0.035, 0.12);
    ball(g, gilt, s * (w / 2 - 0.05), ridge + 0.12, 0, 0.07);
    point(g, gilt, s * (w / 2 - 0.05), ridge + 0.27, 0, 0.03, 0.2);
    const vent = group(g, s * 1.2, ridge - 0.075, 0.18);
    vent.name = 'opening-roof-vent';
    vent.rotation.x = -0.42;
    box(vent, glass, 0, 0, 0, 0.52, 0.014, 0.36);
    for (const edge of [-1, 1]) {
      bevelBox(vent, brass, edge * 0.28, 0.006, 0, 0.035, 0.05, 0.42);
      bevelBox(vent, gold, 0, 0.006, edge * 0.2, 0.59, 0.045, 0.035);
      beam(vent, brass, v(edge * 0.24, -0.16, -0.16), v(edge * 0.24, 0.01, 0.12), 0.012);
      disc(vent, gilt, edge * 0.19, 0.014, -0.2, 0.025, 0.06).rotation.z = Math.PI / 2;
    }
    box(vent, gold, 0, 0.025, 0, 0.025, 0.025, 0.38);
  }
  for (let i = 0; i < 18; i++) {
    const x = -w / 2 + 0.22 + i * ((w - 0.44) / 17);
    if (Math.abs(x) < 0.72) continue;
    if (i % 2) shape(g, ring, gilt, x, ridge + 0.1, 0, 0.06, 0.06, 0.3);
    else point(g, gilt, x, ridge + 0.1, 0, 0.03, 0.15);
  }

  const crown = group(g, 0, ridge - 0.3, 0);
  crown.name = 'dome';
  shape(crown, drum, glass, 0, 0.35, 0, 0.62, 0.7, 0.62);
  lathe(crown, ivory, [[0.6, 0.66], [0.72, 0.66], [0.74, 0.71], [0.6, 0.74]]);
  const bell: number[][] = [];
  for (let i = 0; i <= 10; i++) {
    const a = (i / 10) * (Math.PI / 2);
    bell.push([0.66 * Math.cos(a), 0.74 + 0.74 * Math.sin(a)]);
  }
  lathe(crown, glass, bell);
  for (let i = 0; i < 8; i++) {
    const a = (i * tau) / 8;
    box(crown, ivory, 0.62 * Math.sin(a), 0.35, 0.62 * Math.cos(a), 0.05, 0.7, 0.05);
    const light = group(crown, 0.58 * Math.sin(a + tau / 16), 0.42, 0.58 * Math.cos(a + tau / 16));
    light.rotation.y = a + tau / 16;
    shape(light, tracery, gilt, 0, 0, 0.02, 0.17, 0.2, 0.2);
    const rib = group(crown, 0, 0.74, 0);
    rib.rotation.y = a;
    shape(rib, spine, ivory, 0, 0, 0, 0.67, 0.75, 0.67);
  }
  for (const a of [0, 0.62]) {
    const r = 0.67 * Math.cos(a);
    shape(crown, hoop, gilt, 0, 0.74 + 0.74 * Math.sin(a), 0, r, r, r * 1.6).rotation.x = Math.PI / 2;
  }
  disc(crown, ivory, 0, 1.5, 0, 0.13, 0.05);
  disc(crown, glow, 0, 1.6, 0, 0.09, 0.16);
  for (let i = 0; i < 4; i++) {
    const a = (i * tau) / 4 + tau / 8;
    box(crown, ivory, 0.095 * Math.sin(a), 1.6, 0.095 * Math.cos(a), 0.025, 0.16, 0.025);
  }
  disc(crown, ivory, 0, 1.69, 0, 0.12, 0.03);
  point(crown, gilt, 0, 1.8, 0, 0.1, 0.2);
  ball(crown, gilt, 0, 1.93, 0, 0.045);
  point(crown, gilt, 0, 2.06, 0, 0.022, 0.22);
  const lamp = group(crown, 0, 0.2, 0);
  lamp.name = 'lantern';
  disc(lamp, iron, 0, 0.62, 0, 0.008, 1.2);
  point(lamp, gilt, 0, 0.1, 0, 0.09, 0.08);
  ball(lamp, '!#ffd78a', 0, 0, 0, 0.08);
  ball(lamp, gilt, 0, -0.09, 0, 0.025);

  const porch = group(g, 0, 0, half);
  porch.name = 'porch';
  const pw = 1.1,
    pd = 0.45,
    pe = 1.72,
    pr = 0.62;
  box(porch, stone, 0, sill / 2, pd / 2, pw - 0.08, sill, pd - 0.08);
  stoneCourses(group(porch, 0, 0, pd / 2), pw, pd, sill - 0.04, 0.02, [stone, '#c7bca8', '#a69a85']);
  box(porch, '#e8e0cf', 0, sill + 0.03, pd / 2, pw + 0.06, 0.06, pd + 0.06);
  box(porch, glass, 0, (sill + pe) / 2 + 0.03, pd / 2, pw - 0.04, pe - sill - 0.06, pd);
  const entryRoof = group(porch, 0, 0, (pd - 0.35) / 2);
  entryRoof.name = 'timber-porch-roof';
  shape(entryRoof, porchGable, wood, 0, pe, 0, pw, pr, pd + 0.35);
  tiledGable(entryRoof, pw, pd + 0.35, pe, pr, clay, 0.1);
  for (const side of [-1, 1]) {
    bevelBox(porch, wood, side * (pw / 2 + 0.03), (sill + pe) / 2, pd + 0.03,
      0.1, pe - sill + 0.04, 0.13);
    curvedBracket(porch, '#8a5a34', side * (pw / 2 + 0.03), pe - 0.02, pd - 0.13,
      0.095, 0.31, 0.24);
  }
  const face = group(porch, 0, pe, pd);
  shape(face, archGlass, glass, 0, 0, 0, pw / 2, pr * 0.85, 1);
  shape(face, archRib, ivory, 0, 0, 0.01, pw / 2, pr * 0.85, 1.4);
  shape(face, hoop, gilt, 0, 0.26, 0.02, 0.2, 0.2, 1.2);
  disc(face, '#f6d77a', 0, 0.26, 0.015, 0.06, 0.03).rotation.x = Math.PI / 2;
  for (let i = 0; i < 6; i++)
    box(face, gilt, 0, 0.26, 0.02, 0.38, 0.018, 0.018).rotation.z = (i * Math.PI) / 6;
  box(face, ivory, 0, 0, 0.01, pw, 0.05, 0.05);
  for (const s of [-1, 1]) {
    box(porch, ivory, s * (pw / 2), (sill + pe) / 2, pd, 0.06, pe - sill, 0.06);
    box(porch, ivory, s * 0.26, (sill + pe) / 2 - 0.05, pd + 0.01, 0.04, pe - sill - 0.1, 0.04);
    box(porch, ivory, s * (pw / 2), (sill + pe) / 2, 0.02, 0.05, pe - sill, 0.05);
    ball(porch, gilt, s * 0.06, 1.0, pd + 0.04, 0.03);
    ball(porch, gilt, s * (pw / 2), pe + 0.04, pd, 0.045);
  }
  box(porch, ivory, 0, (sill + pe) / 2 - 0.05, pd + 0.01, 0.05, pe - sill - 0.1, 0.04);
  box(porch, ivory, 0, 1.3, pd + 0.01, pw, 0.04, 0.04);
  point(porch, gilt, 0, pe + pr * 0.85 + 0.14, pd - 0.05, 0.05, 0.22);
  ball(porch, gilt, 0, pe + pr * 0.85 + 0.04, pd - 0.05, 0.06);
  for (let i = 0; i < 3; i++) box(porch, stone, 0, 0.06 + i * 0.12, pd + 0.36 - i * 0.12, pw + 0.3 - i * 0.1, 0.12, 0.24);

  const leafy = ['#2f6b45', '#3f8a4a', '#5aa04f', '#7cb653'] as const;
  const blooms = ['#f6a9c6', '#ffffff', '#ffd85a', '#e77fa7', '#ff9a7a'] as const;
  const soil = brush(3);
  for (const s of [-1, 1]) box(g, '#6a4a34', 0, sill + 0.08, s * (half - 0.3), w - 0.3, 0.12, 0.36);
  for (let i = 0; i < 14; i++) {
    const x = -w / 2 + 0.35 + (i % 7) * ((w - 0.7) / 6);
    const z = (i < 7 ? -1 : 1) * (half - 0.3);
    const h = 0.25 + soil() * 0.35;
    const tone = Math.floor(soil() * leafy.length);
    ball(g, leafy[tone]!, x, sill + 0.14 + h / 2, z, 0.2 + soil() * 0.08, h, 0.18);
    ball(g, leafy[(tone + 2) % leafy.length]!, x + 0.13, sill + 0.2, z, 0.14, 0.12, 0.13);
    for (let k = 0; k < 3; k++)
      if (soil() > 0.3)
        ball(g, blooms[(i + k) % blooms.length]!, x + (soil() - 0.5) * 0.3, sill + 0.14 + h * (0.55 + soil() * 0.5), z + (soil() - 0.5) * 0.24, 0.05 + soil() * 0.03);
  }
  for (const x of [-1.2, 1.2]) {
    disc(g, '#b85a32', x, sill + 0.15, 0, 0.15, 0.3);
    disc(g, brass, x, sill + 0.29, 0, 0.16, 0.03);
    disc(g, wood, x, sill + 0.65, 0, 0.035, 0.75);
    for (let k = 0; k < 4; k++) disc(g, '#7a4a2e', x, sill + 0.4 + k * 0.17, 0, 0.042, 0.03);
    for (let i = 0; i < 7; i++) {
      const frond = group(g, x, sill + 1.0, 0);
      frond.name = 'frond';
      frond.rotation.set(0.95 + (i % 2) * 0.3, (i * tau) / 7, 0, 'YXZ');
      ball(frond, i % 2 ? '#3f8a4a' : '#2f6b45', 0, 0.14, 0, 0.08, 0.14, 0.025);
      ball(frond, i % 2 ? '#3f8a4a' : '#2f6b45', 0, 0.32, 0.02, 0.075, 0.14, 0.022).rotation.x = 0.25;
      ball(frond, '#5aa04f', 0, 0.48, 0.08, 0.06, 0.13, 0.02).rotation.x = 0.6;
    }
  }
  [-1.6, -0.8, 0.8, 1.6].forEach((x, i) => {
    const z = i % 2 ? 0.62 : -0.62;
    const top = eave + rise * Math.sqrt(1 - (z / half) ** 2);
    disc(g, iron, x, (top + 1.8) / 2, z, 0.008, top - 1.8);
    ball(g, '#8a5a34', x, 1.76, z, 0.13, 0.07, 0.13);
    ball(g, '#4f9a4c', x, 1.81, z, 0.13, 0.08, 0.13);
    for (let k = 0; k < 5; k++) {
      const a = (k * tau) / 5;
      ball(g, k % 2 ? '#4f9a4c' : blooms[(i + k) % blooms.length]!, x + 0.12 * Math.sin(a), 1.7 - (k % 3) * 0.05, z + 0.12 * Math.cos(a), 0.05);
    }
  });
  for (const s of [-1, 1])
    for (let k = 0; k < 9; k++)
      ball(g, '!#ffdf96', -w / 2 + 0.25 + k * ((w - 0.5) / 8), 2.22 - 0.06 * Math.abs(Math.sin(k * 1.3)), s * 0.4, 0.03);
  disc(g, sage, 0, sill + 0.05, 0, 0.4, 0.04);
  disc(g, ashlar, 0, sill + 0.12, 0, 0.34, 0.14);
  disc(g, '!#a6e4da', 0, sill + 0.195, 0, 0.29, 0.02);
  disc(g, ashlar, 0, sill + 0.36, 0, 0.05, 0.34);
  disc(g, ashlar, 0, sill + 0.54, 0, 0.15, 0.04);
  ball(g, gilt, 0, sill + 0.6, 0, 0.04);

  for (const s of [-1, 1]) {
    box(g, '#b85a32', s * 1.3, 0.2, half + 0.14, 1.1, 0.24, 0.2);
    for (let k = 0; k < 7; k++) {
      const x = s * 1.3 + (k - 3) * 0.15;
      ball(g, k % 2 ? '#4f9a4c' : '#3f8a4a', x, 0.36, half + 0.14, 0.11, 0.09, 0.1);
      ball(g, blooms[(k + (s > 0 ? 1 : 0)) % blooms.length]!, x + 0.04, 0.43, half + 0.18, 0.05);
    }
    for (let k = 0; k < 8; k++) {
      const x = s * (w / 2 + 0.03 - 0.02 * (k % 2));
      ball(g, k % 3 ? '#4f9a4c' : '#2f6b45', x, 0.55 + k * 0.13, half + 0.04, 0.07, 0.09, 0.06);
      if (k % 3 === 1) ball(g, '#f6a9c6', x, 0.6 + k * 0.13, half + 0.08, 0.04);
    }
  }
  for (let k = 0; k < 16; k++) {
    const x = -w / 2 + 0.12 + k * ((w - 0.24) / 15);
    if (Math.abs(x) < 0.62) continue;
    ball(g, k % 2 ? '#3f8a4a' : '#5aa04f', x, eave - 0.03 - 0.05 * (k % 3), half + 0.06, 0.09, 0.08, 0.06);
    if (k % 2) ball(g, blooms[k % blooms.length]!, x + 0.04, eave - 0.1, half + 0.09, 0.045);
  }
  finishSurface(porch, 'timber', mesh => [wood, '#8a5a34'].includes(mesh.userData.tint));
  finishSurface(g, 'metal', mesh => [iron, gold, brass, sage, ivory, '#f6d77a'].includes(mesh.userData.tint));
  finishSurface(g, 'stone', mesh => [stone, ashlar, '#e8e0cf', '#9d9485', '#a49b8b'].includes(mesh.userData.tint));
  finishSurface(g, 'timber', mesh => [wood, '#6a4a34', '#7a4a2e', '#8a5a34'].includes(mesh.userData.tint));
  finishSurface(g, 'terracotta', mesh => mesh.userData.tint === '#b85a32');
}
