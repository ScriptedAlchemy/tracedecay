import * as T from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { ball, box, disc, group, point, shape, walkableLayer } from './models.ts';
import { brush, paper } from './paint.ts';
import { loadingDock } from './springPier.ts';
import { archBridge } from './springBridge.ts';
import { millLane, millPavingLength, millSteps, bank, deck, landing, quay, river, plunge, stairs, terrace, upper, summit, plaza } from './springRoutes.ts';
import { finishSurface } from './surfaces.ts';

const dressed = new RoundedBoxGeometry(1, 1, 1, 1, 0.083);
dressed.userData.shared = true;
const stones = ['#c8a78e', '#cead8a', '#aba09c', '#a89987', '#c9b8a1', '#988884', '#bba899'];
const coping = '#e0c6a2';

export function stone(parent: T.Group, shade: string, x: number, y: number, z: number, w: number, h: number, d: number) {
  return shape(parent, dressed, shade, x, y, z, w, h, d);
}

const postPanes = new T.CylinderGeometry(0.146, 0.113, 0.31, 6, 1, true);
const postHood = new T.LatheGeometry(
  [[0.178, 0], [0.17, 0.024], [0.086, 0.069], [0.042, 0.115], [0.036, 0.145], [0, 0.145]]
    .map(([r, h]) => new T.Vector2(r, h)),
  6,
);
postPanes.userData.shared = postHood.userData.shared = true;
let postGlass: T.MeshBasicMaterial | undefined;

export function glowPost(root: T.Group, x: number, y: number, z: number, size = 1) {
  const p = group(root, x, y, z);
  p.name = 'lantern-post';
  p.scale.setScalar(size);
  const iron = '#432f32';
  const brass = '#e29a43';
  if (!postGlass && typeof document !== 'undefined') {
    const { c, dab, finish } = paper(96, 192, 31);
    c.translate(48, 0);
    c.scale(1, 1.8);
    const light = c.createRadialGradient(0, 58, 5, 0, 55, 60);
    light.addColorStop(0, '#ffffed');
    light.addColorStop(0.42, '#fff38c');
    light.addColorStop(0.76, '#ffb22b');
    light.addColorStop(1, '#ed6715');
    c.fillStyle = light;
    c.fillRect(-48, 0, 96, 108);
    c.resetTransform();
    for (const side of [-1, 1]) {
      c.setTransform(side, 0, 0, 1, 48, 0);
      c.fillStyle = iron;
      c.fillRect(40, 0, 8, 192);
      c.beginPath();
      c.moveTo(42, 68);
      c.bezierCurveTo(40, 29, 13, 36, 0, 8);
      c.bezierCurveTo(19, 28, 35, 7, 22, 5);
      c.moveTo(42, 141);
      c.quadraticCurveTo(41, 170, 0, 187);
      c.lineWidth = 5;
      c.strokeStyle = iron;
      c.stroke();
      c.fillStyle = brass;
      c.fillRect(38, 0, 2, 192);
      dab('#71391c', 30, 174, 5, 11, 0.72);
    }
    const map = finish(7);
    map.wrapS = T.RepeatWrapping;
    map.repeat.x = 6;
    postGlass = new T.MeshBasicMaterial({ map });
    postGlass.userData.shared = true;
  }
  stone(p, '#b09986', 0, 0.05, 0, 0.358, 0.1, 0.358);
  stone(p, '#c3a68d', 0, 0.27, 0, 0.31, 0.37, 0.31);
  box(p, '#927565', 0, 0.457, 0, 0.35, 0.052, 0.35);
  stone(p, coping, 0, 0.52, 0, 0.41, 0.083, 0.41);
  disc(p, iron, 0, 0.59, 0, 0.113, 0.064);
  disc(p, brass, 0, 0.62, 0, 0.127, 0.022);
  shape(p, postPanes, postGlass ?? '!#ffbc40', 0, 0.78, 0);
  disc(p, iron, 0, 0.945, 0, 0.168, 0.034);
  disc(p, brass, 0, 0.965, 0, 0.174, 0.014);
  shape(p, postHood, '#47404a', 0, 0.97, 0);
  ball(p, '#efb551', 0, 1.14, 0, 0.038, 0.044, 0.038);
  finishSurface(p, 'stone', mesh => mesh.geometry === dressed || mesh.userData.tint === '#927565');
  finishSurface(p, 'metal', mesh => [iron, brass, '#47404a', '#efb551'].includes(mesh.userData.tint));
}

function paving(seed: number) {
  const size = 1024, rows = 20;
  const { c, dab, finish, random: r } = paper(size, size, seed);
  const tints = ['#dfb69c', '#efd2ae', '#c5aca4', '#ddbdac', '#bdaba7', '#e5c5a9', '#d1b5a1'];
  const moss: [number, number][] = [];
  const joint = (row: number, x: number) => {
    const u = 2 * Math.PI * x / size, v = 2 * Math.PI * row / rows;
    return row * size / rows + 11 * Math.sin(2 * u + 3 * v) + 5 * Math.sin(4 * u - 5 * v);
  };
  c.fillStyle = '#927663';
  c.fillRect(0, 0, size, size);
  for (let j = 0; j < rows; j++) {
    const count = 15 + Math.floor(r() * 5);
    const step = size / count, offset = -step * r();
    const tilt = r() * 12 - 6;
    let left = offset, base = offset + tilt;
    for (let i = 1; i <= count; i++) {
      const right = i === count ? offset + size : offset + (i + r() * 0.42 - 0.21) * step;
      const foot = i === count ? right + tilt : right + r() * 12 - 6;
      const topLeft = joint(j, left), topRight = joint(j, right);
      const bottomLeft = joint(j + 1, base), bottomRight = joint(j + 1, foot);
      const x = (left + right + base + foot) / 4, y = (topLeft + topRight + bottomLeft + bottomRight) / 4;
      const tint = tints[Math.floor(r() * tints.length)]!;
      const corners = [[left, topLeft], [right, topRight], [foot, bottomRight], [base, bottomLeft]] as const;
      const outline = new Path2D();
      for (let k = 0; k < 4; k++) {
        const [cx, cy] = corners[k]!;
        const [px, py] = corners[(k + 3) % 4]!, [nx, ny] = corners[(k + 1) % 4]!;
        const radius = 0.09 + r() * 0.27;
        const sx = cx + (px - cx) * radius, sy = cy + (py - cy) * radius;
        if (k === 0) outline.moveTo(sx, sy);
        else outline.lineTo(sx, sy);
        const wear = r() ** 4 * 0.21;
        outline.quadraticCurveTo(cx + (x - cx) * wear, cy + (y - cy) * wear,
          cx + (nx - cx) * radius, cy + (ny - cy) * radius);
      }
      outline.closePath();
      const flecks = Math.floor(r() * 2 ** 32);
      if (r() < 0.29) moss.push([left, topLeft]);
      const dx = Math.min(left, base) < 0 ? size : Math.max(right, foot) > size ? -size : 0;
      const dy = Math.min(topLeft, topRight) < 0 ? size : Math.max(bottomLeft, bottomRight) > size ? -size : 0;
      for (const u of dx ? [0, dx] : [0]) for (const v of dy ? [0, dy] : [0]) {
        c.save();
        c.translate(u, v);
        const speck = brush(flecks);
        const bevel = c.createLinearGradient(x - 17, y - 17, x + 17, y + 17);
        bevel.addColorStop(0, '#ffebc3');
        bevel.addColorStop(0.5, tint);
        bevel.addColorStop(1, '#987467');
        c.fillStyle = bevel;
        c.fill(outline);
        c.translate(x - speck(), y - speck());
        c.scale(0.84 + speck() * 0.1, 0.81 + speck() * 0.1);
        c.translate(-x, -y);
        c.globalAlpha = 0.72 + speck() * 0.24;
        c.fillStyle = tint;
        c.fill(outline);
        c.clip(outline);
        for (let s = 0; s < 16; s++) {
          const w = s < 5 ? 14 : 3;
          dab(s % 2 ? '#fff7d84c' : '#834c4331',
            left + speck() * (right - left), topLeft + speck() * (bottomLeft - topLeft),
            1 + speck() * w, 0.6 + speck() * w * 0.6, speck() - 0.5);
        }
        c.restore();
      }
      left = right;
      base = foot;
    }
  }
  for (const [x, y] of moss) {
    const spread = 5 + r() * 11;
    for (let i = 0; i < 16; i++) {
      const t = (r() * 2 - 1) * spread;
      const px = (size + x + (i % 2 ? t : r() * 5 - 2)) % size;
      const py = (size + y + (i % 2 ? r() * 4 - 2 : t)) % size;
      dab(i < 9 ? '#68702c' : '#babc42', px, py, 0.8 + r() * 3, 0.6 + r() * 2, r() * Math.PI);
    }
  }
  const map = finish(21);
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.anisotropy = 8;
  map.repeat.set(5, 8);
  return new T.MeshLambertMaterial({ map });
}

export function promenade(parent: T.Group, seed: number) {
  const r = brush(seed);
  const paved = paving(seed);
  const walk = new T.PlaneGeometry(20, 32, 1, 128);
  const coords = walk.attributes.position!;
  const uv = walk.attributes.uv!;
  for (let i = 1; i < coords.count; i += 2) {
    const edge = bank(-coords.getY(i) - 10);
    coords.setX(i, edge);
    uv.setX(i, (edge + 10) / 20);
  }
  const west = shape(parent, walk, paved, 0, 0, -10);
  west.rotation.x = -Math.PI / 2;
  west.layers.enable(walkableLayer);
  // Match the curved bank all the way down to the canal bed.
  const soil = new T.Shape();
  soil.moveTo(-23, -6);
  for (let i = 0; i <= 128; i++) {
    const z = 6 - i / 4;
    soil.lineTo(bank(z), -z);
  }
  soil.lineTo(-23, 26);
  const backing = new T.ExtrudeGeometry(soil, { depth: 1.34, bevelEnabled: false });
  const bankSurface = shape(parent, backing, '#8a8856', 0, -1.35, 0);
  bankSurface.rotation.x = -Math.PI / 2;
  bankSurface.layers.enable(walkableLayer);
  box(parent, '#a09269', 19.45, -0.67, -10, 18, 1.32, 32);
  const east = shape(parent, new T.PlaneGeometry(20, 32), paved, 20.45, 0, -10);
  east.rotation.x = -Math.PI / 2;
  east.layers.enable(walkableLayer);
  const tint = () => stones[Math.floor(r() * stones.length)]!;
  quayWalls(parent, tint);
  loadingDock(parent, seed);
  for (let i = 0; i < 6; i++) {
    const z = 2.35 - i * 1.43, x = bank(z);
    const p = group(parent, x, 0, z);
    box(p, '#80503a', 0, 0.39, 0, 0.17, 0.78, 0.17);
    for (const y of [0.65, 0.694, 0.74]) disc(p, '#c9a276', 0, y, 0, 0.134, 0.039);
    if (!i) continue;
    for (const y of [0.32, 0.61]) {
      const rail = box(p, y > 0.5 ? '#a96536' : '#81523b', -0.077, y, 0.715, 0.09, 0.105, 1.43);
      rail.rotation.y = -0.108;
    }
  }
  hallStairs(parent, tint);
  return paved;
}

const quayEnd = 6.16;
const wallWidth = .39;

export function quayWalls(parent: T.Group, tint: () => string) {
  for (const east of [false, true]) {
    for (let z = quayEnd; z > -26; z -= 0.54) {
      const x = east ? river.right : bank(z);
      const wall = group(parent, x, 0, z);
      wall.rotation.y = east ? 0 : Math.atan2(bank(z + 0.27) - bank(z - 0.27), 0.54);
      const d = 0.54 / Math.cos(wall.rotation.y);
      for (let i = 0; i < 4; i++) {
        const brick = i > 1 ? box : stone;
        brick(wall, tint(), 0, -0.13 - i * 0.25, i % 2 ? d / 2 : 0, wallWidth, 0.253, d + 0.01);
      }
      if (east && Math.abs(z - landing.center) < landing.opening) {
        // Consume the normal parapet tint so the rest of the stonework stays stable.
        tint();
        continue;
      }
      if (Math.abs(z - river.crossing) < 1.34) {
        // Fit the last partial course to the post without narrowing the
        // walkway. The downstream course already meets its corner post.
        const end = river.crossing - river.width / 2 - 0.17;
        const start = z - 0.27;
        if (start < end) {
          const join = group(parent, x, 0, (start + end) / 2);
          const length = end - start + 0.02;
          stone(join, coping, 0, quay.capY, 0, quay.capWidth, quay.capHeight, length);
          stone(join, stones[0]!, 0, 0.233, 0, 0.32, 0.265, length);
          stone(join, coping, 0, 0.393, 0, 0.392, 0.082, length);
        }
        continue;
      }
      stone(wall, coping, 0, quay.capY, 0, quay.capWidth, quay.capHeight, d);
      if (z > -6.4 && !east) continue;
      stone(wall, tint(), 0, 0.233, 0, 0.32, 0.265, d);
      stone(wall, coping, 0, 0.393, 0, 0.392, 0.082, d);
    }
  }
}

function stairFlight(parent: T.Group, tint: () => string, { first, count }: Pick<typeof stairs, 'first' | 'count'>) {
  for (let i = 0; i < count; i++) {
    const z = -first - (i + 0.5) * stairs.depth;
    const y = (i + 1) * stairs.height;
    shape(parent, new T.BoxGeometry(2.36, y, stairs.depth + 2 * stairs.nosing), '#907261', 0, y / 2 - 0.015, z)
      .layers.enable(walkableLayer);
    for (let j = -2; j <= 2; j++)
      stone(parent, j % 2 ? '#cbad92' : '#d9c2a8', j * 0.474, y - 0.08, z, 0.47, 0.16, stairs.depth + 2 * stairs.nosing)
        .layers.enable(walkableLayer);
    // A dark joint under the lip keeps the risers legible from the street.
    box(parent, '#896353', 0, y - 0.123, z + stairs.depth / 2 + stairs.nosing, 2.34, 0.036, 0.004);
    for (const side of [-1, 1]) {
      if (i % 4 === 0) glowPost(parent, 1.29 * side, y, z, 0.87);
      stone(parent, tint(), side * 1.29, y / 2 + 0.11, z, 0.24, y + 0.22, stairs.depth);
    }
  }
}

export function hallStairs(parent: T.Group, tint: () => string) {
  stairFlight(parent, tint, stairs);
  for (const side of [-1, 1]) {
    const sign = group(parent, side * 2.45, 0, -12.65);
    sign.name = 'street-banner';
    disc(sign, '#7b522e', 0, 1.64, 0, 0.042, 3.28);
    point(sign, '#ebb147', 0, 3.41, 0, 0.086, 0.27);
    box(sign, '#edc263', 0, 3.05, 0, 0.67, 0.06, 0.07);
    box(sign, '#343465', 0, 2.43, 0.046, 0.49, 1.18, 0.03);
    for (const edge of [-1, 1])
      box(sign, '#e9b348', 0.218 * edge, 2.43, 0.067, 0.024, 1.1, 0.015);
    box(sign, '#f4c04c', 0, 2.48, 0.068, 0.21, 0.21, 0.025).rotation.z = Math.PI / 4;
    box(sign, '#343465', 0, 2.48, 0.091, 0.12, 0.12, 0.025).rotation.z = Math.PI / 4;
  }
  stone(parent, '#d9c2a8', 0, terrace - 0.08, -14.9, 2.34, 0.16, 0.46).layers.enable(walkableLayer);
  // Leave the glasshouse bay open. The hall's east wing rests on the rear course.
  shape(parent, new T.BoxGeometry(12, terrace, 10), '#9b8974', -2.6, terrace / 2, -19.68).layers.enable(walkableLayer);
  box(parent, '#9b8974', 4.05, terrace / 2, -21.68, 1.3, terrace, 6).layers.enable(walkableLayer);
  for (let i = 0; i < 6; i++) for (let j = -10; j <= 3; j++) {
    const x = j * 0.774 + (i % 2 ? 0.39 : 0);
    stone(parent, tint(), x, 0.143 + i * 0.286, -14.83, 0.769, 0.284, 0.38);
    if (i === 5 && Math.abs(x) > 1.2) stone(parent, coping, x, terrace + 0.02, -14.82, 0.78, 0.1, 0.45);
  }
}

function millApproach(parent: T.Group, paved: T.Material, tint: () => string) {
  const lane = group(parent);
  lane.name = 'mill-approach';
  const length = millLane.getLength();
  const points: number[] = [], uv: number[] = [], faces: number[] = [];
  const segments = 88;
  // End the ribbon underneath the first nosing. The near end overlaps
  // the level market paving, with matching world-space cobblestone UVs.
  const stop = millPavingLength;
  const start = 6;
  for (let i = 0; i <= segments; i++) {
    const d = T.MathUtils.lerp(start, stop + .2, i / segments);
    const center = millLane.getPointAt(d / length);
    const tangent = millLane.getTangentAt(d / length);
    for (const side of [-1, 1]) {
      const x = center.x - tangent.z * side * 1.18;
      const z = center.z + tangent.x * side * 1.18;
      points.push(x, .006, z);
      uv.push((x + 10) / 20, (6 - z) / 32);
      if (i % 3 === 0 && d > 9 && d < stop - .32) {
        const curb = stone(lane, tint(), x, .026, z, .19, .13, .56);
        curb.rotation.y = Math.atan2(tangent.x, tangent.z);
        if (i % 18 === 0) glowPost(lane, x, .09, z, .78);
      }
    }
    const j = 2 * i;
    if (i) faces.push(j - 2, j - 1, j, j, j - 1, j + 1);
  }
  const strip = new T.BufferGeometry();
  strip.setAttribute('position', new T.Float32BufferAttribute(points, 3));
  strip.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  strip.setIndex(faces);
  strip.computeVertexNormals();
  shape(lane, strip, paved, 0, 0, 0).layers.enable(walkableLayer);
  stairFlight(group(lane, millSteps, 0, 0), tint, stairs);
  const foot = stairs.first + stairs.depth * stairs.count;
  const depth = upper.first - foot;
  // Continue the hall terrace west beneath the landing and planted upper flight.
  box(lane, '#927865', -11.3, terrace / 2 - .08, -(foot + plaza) / 2, 5.4, terrace, plaza - foot);
  box(lane, '#759042', -11.3, terrace - .045, -(foot + plaza) / 2, 5.4, .09, plaza - foot).layers.enable(walkableLayer);
  for (let i = 0; i < 5; i++) {
    const z = -foot - (i + .5) * depth / 5;
    stone(lane, coping, millSteps, terrace - .08, z, 2.82, .16, depth / 5 + .01).layers.enable(walkableLayer);
  }
  stairFlight(group(lane, millSteps, terrace, 0), tint, upper);
}

export function upperSteps(parent: T.Group, seed: number, paved: T.Material) {
  const random = brush(seed);
  const tint = () => stones[Math.floor(random() * stones.length)]!;
  millApproach(parent, paved, tint);
  stairFlight(group(parent, upper.x, terrace, 0), tint, upper);
  shape(parent, new T.BoxGeometry(11, summit + 0.99, 7), '#8a7265', -8.5, (summit - 1) / 2 - 0.005, -plaza - 3.5);
  {
    const top = new T.PlaneGeometry(11, 7);
    const uv = top.attributes.uv!;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 11 / 20, uv.getY(i) * 7 / 32);
    const paving = shape(parent, top, paved, -8.5, summit, -plaza - 3.5);
    paving.rotation.x = -Math.PI / 2;
    paving.layers.enable(walkableLayer);
  }
  for (let row = 0; row < 15; row++) for (let col = 0; col < 14; col++) {
    const x = -13.66 + col * 0.776 + (row % 2) * 0.22;
    if (Math.min(Math.abs(x - upper.x), Math.abs(x - millSteps)) < 1.62) continue;
    stone(parent, tint(), x, summit - 0.145 - row * 0.29, -plaza, 0.777, 0.29, 0.36);
    if (!row) stone(parent, coping, x, summit + 0.07, -plaza, 0.78, 0.14, 0.45);
  }
  for (const x of [-13.45, -8.45, -4.05]) glowPost(parent, x, summit + 0.14, -plaza);
}

export function springBridge(parent: T.Group, seed: number) {
  const bridge = group(parent, 0, 0, river.crossing);
  bridge.name = 'stone-bridge';
  archBridge(bridge, seed);
  for (const x of [river.left + 0.025, river.right - 0.025])
    for (const side of [-1, 1]) glowPost(bridge, x, deck(x) + 0.09, side * river.width / 2, 1.04);
}

export function canal(reflections = true) {
  // Sample the same bank curve as the masonry. Plane +Y points upstream.
  const centerZ = -19;
  const surface = new T.PlaneGeometry(64, 78, 1, 156);
  const positions = surface.getAttribute('position');
  const banks = new T.BufferAttribute(new Float32Array(positions.count * 2), 2);
  for (let i = 0; i < positions.count; i++) {
    const z = centerZ - positions.getY(i);
    banks.setXY(i, bank(z) + wallWidth / 2, river.right - wallWidth / 2);
  }
  surface.setAttribute('banks', banks);
  const water = new Reflector(surface, {
    textureWidth: 640, textureHeight: 384, multisample: 0,
    shader: {
      name: 'Canal',
      uniforms: {
        color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null },
        channel: { value: new T.Vector3(river.crossing, river.width / 2, quayEnd) },
        plunge: { value: new T.Vector2(plunge.x, plunge.z) }, flow: { value: 0 },
      },
      vertexShader: `
        attribute vec2 banks;
        uniform mat4 textureMatrix;
        varying vec4 projection;
        varying vec3 world;
        varying vec2 shore;
        varying vec2 plane;
        void main() {
          projection = textureMatrix * vec4(position,1.);
          shore = banks;
          plane = position.xy;
          world = (modelMatrix * vec4(position,1.)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
        }`,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform vec3 channel;
        uniform vec2 plunge;
        uniform float flow;
        varying vec4 projection;
        varying vec3 world;
        varying vec2 shore;
        varying vec2 plane;
        vec3 wave(vec2 p, vec2 d, float f, float a, float o, float blur) {
          float k=a*clamp(1.6-blur*f,0.,1.);
          float t=f*dot(d,p)+o;
          return vec3(d*(k*cos(t)),k*sin(t)/f);
        }
        void main() {
          float blur=length(fwidth(plane));
          vec2 q=plane+vec2(.55*sin(plane.y*.37+1.7),.4*sin(plane.x*.29+.4));
          q+=vec2(.16*sin(plane.y*2.3+plane.x),.13*sin(plane.x*1.9+plane.y*.71));
          // Plane y points upstream. Integer phase speeds carry crests
          // toward the harbor and match on both sides of the 2π wrap.
          vec3 w=wave(q,vec2(.24,.97),4.3,.047,2.*flow,blur)
            +wave(q,vec2(-.52,.85),7.9,.078,1.3+3.*flow,blur)
            +wave(q,vec2(.46,.89),12.7,.08,4.1+5.*flow,blur)
            +wave(q,vec2(-.16,.99),19.3,.07,2.2+7.*flow,blur)
            +wave(q,vec2(.7,.71),31.,.05,5.6+9.*flow,blur);
          vec3 n=normalize(vec3(-w.x,1.,w.y));
          vec3 v=normalize(cameraPosition-world);
          float facing=max(dot(v,n),0.);
          float swell=.5+.5*sin(plane.x*.21+sin(plane.y*.13)*2.)*sin(plane.y*.17+1.1);
          vec3 deep=mix(vec3(.004,.05,.13),vec3(.017,.18,.27),swell);
          vec3 body=mix(deep,vec3(.035,.29,.45),smoothstep(.1,.75,1.-facing));
          float crest=w.z/.04;
          body=mix(body*.78,body+vec3(.03,.115,.17),smoothstep(-.6,.85,crest+dot(n.xz,v.xz)*2.5));
          vec3 rgb=body;
          #ifndef SINGLE_PASS
            float fresnel=mix(.3,.78,pow(1.-facing,3.));
            vec2 uv=projection.xy/projection.w+vec2(n.x*.035,n.z*.09);
            vec3 reflection=texture2D(tDiffuse,uv).rgb*vec3(.58,.82,1.);
            float distanceFade=smoothstep(24.,43.,length(cameraPosition-world));
            rgb=mix(body,reflection,fresnel*(1.-.73*distanceFade));
          #endif
          vec3 sun=normalize(vec3(15.,11.,2.));
          float glint=pow(max(dot(n,normalize(v+sun)),0.),260.)*2.;
          float sparkle=smoothstep(.88,1.,crest)*pow(max(dot(reflect(-v,n),normalize(vec3(sun.x,4.,sun.z))),0.),12.);
          rgb+=vec3(1.,.87,.6)*(glint+sparkle*1.4)*clamp(1.8-blur*9.,0.,1.);
          // Break the sky into short flecks across the current. Fade before
          // the flecks shrink below a pixel in the harbor overview.
          float ripple=sin(23.*q.y+3.*sin(q.x*6.+flow)+8.*flow);
          float fleck=smoothstep(.75,1.16,abs(w.x)*4.+w.y*2.+.48*ripple);
          rgb+=vec3(.85,.83,.68)*fleck*(1.-smoothstep(.035,.14,blur));

          // Ground the bridge and both walls even without planar reflections.
          float edge=min(world.x-shore.x,shore.y-world.x);
          float reach=(1.-smoothstep(channel.z-.7,channel.z+.3,world.z))*smoothstep(-.3,0.,edge);
          float shade=1.-smoothstep(.05,1.45,edge+.19*crest);
          float arch=1.-smoothstep(channel.y-.4,channel.y+.75,abs(world.z-channel.x+.24*crest));
          rgb*=1.-reach*max(.54*shade,.62*arch);
          float wash=1.-smoothstep(.035,.24,edge+.08*crest);
          rgb=mix(rgb,vec3(.47,.81,.77),reach*wash*smoothstep(-.35,.85,crest+.52*ripple));
          // The whitewater fans out downstream on the same surface as the canal.
          vec2 pool=world.xz-plunge;
          if (abs(pool.x)<1.1 && pool.y>=0. && pool.y<5.) {
            float radius=length(vec2(pool.x*2.,pool.y));
            float eddy=sin(11.*radius-4.*flow+1.8*sin(7.*pool.x+flow)+crest);
            float fade=(1.-smoothstep(.63,1.08,abs(pool.x)))*(1.-smoothstep(.2,4.9,pool.y));
            float foam=smoothstep(.66,1.2,eddy+.43*crest);
            rgb=mix(rgb,vec3(.048,.47,.62),.55*fade);
            rgb=mix(rgb,vec3(.85,.99,1.),fade*(.74*foam+.21*max(0.,1.-radius)));
          }
          gl_FragColor=vec4(min(rgb,vec3(1.)),1.);
          #include <colorspace_fragment>
        }`,
    },
  });
  if (!reflections) {
    // Reflector draws the entire scene again from the mirrored camera.
    water.onBeforeRender = () => {};
    (water.material as T.ShaderMaterial).defines.SINGLE_PASS = 1;
  }
  water.rotation.x = -Math.PI / 2;
  water.position.set(3, river.water, centerZ);
  return water;
}
