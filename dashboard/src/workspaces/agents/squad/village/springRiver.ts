import * as T from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { ball, box, disc, group, point, shape } from './models.ts';
import { brush, paper } from './paint.ts';
import { bank, deck, river, stairs, terrace } from './springRoutes.ts';

const dressed = new RoundedBoxGeometry(1, 1, 1, 1, 0.083);
const stones = ['#c8a78e', '#cead8a', '#aba09c', '#a89987', '#c9b8a1', '#988884', '#bba899'];
const coping = '#e0c6a2';

export function stone(parent: T.Group, shade: string, x: number, y: number, z: number, w: number, h: number, d: number) {
  return shape(parent, dressed, shade, x, y, z, w, h, d);
}

export function glowPost(root: T.Group, x: number, y: number, z: number, size = 1) {
  const p = group(root, x, y, z);
  p.name = 'lantern-post';
  p.scale.setScalar(size);
  const iron = '#443541';
  stone(p, '#887675', 0, 0.25, 0, 0.32, 0.5, 0.32);
  stone(p, coping, 0, 0.52, 0, 0.41, 0.083, 0.41);
  disc(p, iron, 0, 0.59, 0, 0.123, 0.08);
  disc(p, '!#ffac39', 0, 0.78, 0, 0.115, 0.34);
  box(p, '!#fff4ab', 0, 0.78, 0, 0.17, 0.283, 0.17);
  for (const a of [-0.097, 0.097]) for (const b of [-0.097, 0.097])
    box(p, iron, a, 0.78, b, 0.02, 0.34, 0.02);
  disc(p, iron, 0, 0.955, 0, 0.174, 0.052);
  point(p, '#4c5151', 0, 1.04, 0, 0.165, 0.16);
  ball(p, '#efb551', 0, 1.14, 0, 0.044);
}

function paving(seed: number) {
  const { c, dab, finish, random: r } = paper(1024, 1024, seed);
  c.fillStyle = '#856a53';
  c.fillRect(0, 0, 1024, 1024);
  for (let j = 0; j < 20; j++) {
    const count = 9 + Math.floor(r() * 5);
    const step = 1024 / count;
    let start = -step * r();
    const offset = start;
    for (let i = 0; i < count; i++) {
      const end = i < count - 1 ? offset + (i + 0.8 + r() * 0.4) * step : offset + 1024;
      const y = 51.2 * j + 1, h = 47 + 3 * r();
      const tint = ['#d7af88', '#f0d3a6', '#c2a996', '#dbbe9e', '#b6a6a2', '#e1c5a4'][Math.floor(r() * 6)]!;
      const a = r() * 7, b = r() * 6;
      for (const dx of start < 0 ? [0, 1024] : [0]) {
        const x = start + dx + 1, w = end - start - 2;
        const g = c.createLinearGradient(x, y, x + 8, y + h);
        for (const [p, color] of [[0, '#fff0c0'], [0.09, tint], [0.7, tint], [1, '#896f62']] as const)
          g.addColorStop(p, color);
        c.beginPath();
        c.moveTo(x + a + 3, y + 1);
        c.lineTo(x + w - b - 3, y);
        c.quadraticCurveTo(x + w + 2, y, x + w - 1, y + b + 5);
        c.lineTo(x + w, y + h - a);
        c.lineTo(x + w - a, y + h);
        c.lineTo(x + 6, y + h - 1);
        c.quadraticCurveTo(x, y + h, x, y + h - b - 6);
        c.lineTo(x + 1, y + a + 4);
        c.closePath();
        c.fillStyle = g;
        c.fill();
        for (let s = 0; s < 26; s++)
          dab(s % 2 ? '#fffde21c' : '#602d2216', x + r() * w, y + r() * h, r() * 4, 0.45 + r() * 2);
      }
      start = end;
    }
  }
  const map = finish(24);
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
  shape(parent, walk, paved, 0, 0, -10).rotation.x = -Math.PI / 2;
  box(parent, '#8a8856', -11, -0.68, -10, 24, 1.34, 32);
  box(parent, '#a09269', 19.45, -0.67, -10, 18, 1.32, 32);
  shape(parent, new T.PlaneGeometry(20, 32), paved, 20.45, 0, -10).rotation.x = -Math.PI / 2;
  const tint = () => stones[Math.floor(r() * stones.length)]!;
  for (const east of [false, true]) {
    for (let z = 4; z > -25; z -= 0.54) {
      const x = east ? river.right : bank(z);
      const wall = group(parent, x, 0, z);
      wall.rotation.y = east ? 0 : Math.atan2(bank(z + 0.27) - bank(z - 0.27), 0.54);
      const d = 0.54 / Math.cos(wall.rotation.y);
      for (let i = 0; i < 4; i++) {
        const brick = i > 1 ? box : stone;
        brick(wall, tint(), 0, -0.13 - i * 0.25, i % 2 ? d / 2 : 0, 0.39, 0.253, d + 0.01);
      }
      if (Math.abs(z - river.crossing) < 1.34) continue;
      stone(wall, coping, 0, 0.058, 0, 0.42, 0.127, d);
      if (z > -6 && !east) continue;
      stone(wall, tint(), 0, 0.233, 0, 0.32, 0.265, d);
      stone(wall, coping, 0, 0.393, 0, 0.392, 0.082, d);
    }
  }
  for (let i = 0; i < 7; i++) {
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
}

export function hallStairs(parent: T.Group, tint: () => string) {
  for (let i = 0; i < stairs.count; i++) {
    const z = -stairs.first - (i + 0.5) * stairs.depth;
    const y = (i + 1) * stairs.height;
    box(parent, '#907261', 0, y / 2 - 0.05, z, 2.36, y, stairs.depth);
    for (let j = -2; j <= 2; j++)
      stone(parent, j % 2 ? '#cbad92' : '#d9c2a8', j * 0.474, y - 0.08, z, 0.47, 0.16, stairs.depth + 0.023);
    for (const side of [-1, 1]) {
      if (i % 4 === 0) glowPost(parent, 1.29 * side, y, z, 0.87);
      stone(parent, tint(), side * 1.29, y / 2 + 0.11, z, 0.24, y + 0.22, stairs.depth);
    }
  }
  for (const side of [-1, 1]) {
    const sign = group(parent, side * 1.86, 0, -12.65);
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
  box(parent, '#9b8974', -2, terrace / 2 - 0.01, -19.68, 13.2, terrace, 10);
  for (let i = 0; i < 6; i++) for (let j = -10; j <= 5; j++) {
    const x = j * 0.774 + (i % 2 ? 0.39 : 0);
    stone(parent, tint(), x, 0.143 + i * 0.286, -14.83, 0.769, 0.284, 0.38);
    if (i === 5) stone(parent, coping, x, terrace + 0.02, -14.82, 0.78, 0.1, 0.45);
  }
}

export function springBridge(parent: T.Group, seed: number) {
  const r = brush(seed);
  const span = river.right - river.left;
  const dz = river.width;
  const count = 32;
  const w = span / count;
  const bridge = group(parent, 0, 0, river.crossing);
  bridge.name = 'stone-bridge';
  for (let i = 0; i < count; i++) {
    const x = river.left + (i + 0.5) * w;
    const pitch = Math.atan2(deck(x + w / 2) - deck(x - w / 2), w);
    const row = group(bridge, x, deck(x), 0);
    row.name = 'deck';
    row.rotation.z = pitch;
    box(row, '#998276', 0, -0.177, 0, w * 1.24, 0.35, dz);
    for (let j = -3; j <= 3; j++)
      stone(row, stones[Math.floor(r() * stones.length)]!, 0, -0.044, j * 0.286, w / Math.cos(pitch), 0.095, 0.283);
    for (const side of [-1, 1]) {
      const edge = side * dz * 0.47;
      stone(row, stones[i % 7]!, 0, 0.093, edge, w * 1.1, 0.33, 0.243);
      stone(row, coping, 0, 0.304, edge, w * 1.11, 0.104, 0.292);
      if (i === 1 || i === count - 2) glowPost(bridge, x, deck(x), edge);
    }
    const a = (2 * (i + 0.5)) / count - 1;
    const underside = 0.52 - 2.38 * a * a;
    const h = Math.max(0.02, deck(x) - 0.22 - underside);
    box(bridge, '#907568', x, underside + h / 2, 0, w + 0.007, h, dz * 0.97);
    for (const side of [-1, 1]) {
      const block = stone(bridge, stones[(i * 3) % 7]!, x, underside + 0.076, side * dz / 2, w * 1.15, 0.37, 0.132);
      block.rotation.z = Math.atan2(-4.76 * a, span / 2);
    }
  }
}

export function canal() {
  const water = new Reflector(new T.PlaneGeometry(48, 60), {
    textureWidth: 640, textureHeight: 384, multisample: 0,
    shader: {
      name: 'Canal',
      uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null } },
      vertexShader: `
        uniform mat4 textureMatrix;
        varying vec4 projection;
        varying vec2 plane;
        void main() {
          projection = textureMatrix * vec4(position,1.);
          plane = position.xy;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
        }`,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        varying vec4 projection;
        varying vec2 plane;
        float grain(vec2 p) {
          return fract(sin(dot(p,vec2(83.02,13.49))) * 7521.4);
        }
        float ripples(vec2 p) {
          vec2 a=floor(p), b=smoothstep(0.,1.,fract(p));
          return mix(mix(grain(a),grain(a+vec2(1,0)),b.x),
            mix(grain(a+vec2(0,1)),grain(a+1.),b.x),b.y);
        }
        void main() {
          vec2 p=plane*vec2(3.2,17.);
          float a=ripples(p)*.6+ripples(p*2.9)*.4;
          vec2 uv=projection.xy/projection.w+vec2(.012,.065)*(a-.5);
          vec3 reflection=texture2D(tDiffuse,uv).rgb;
          vec3 deep=mix(vec3(.013,.176,.216),vec3(.032,.39,.45),ripples(plane*.67));
          vec3 rgb=mix(deep,reflection,.32+.28*a);
          rgb+=vec3(1.,.91,.65)*1.4*smoothstep(.80,.91,a);
          gl_FragColor=vec4(rgb,1.);
          #include <colorspace_fragment>
        }`,
    },
  });
  water.rotation.x = -Math.PI / 2;
  water.position.set(3, river.water, -19);
  return water;
}
