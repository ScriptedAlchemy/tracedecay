import * as T from 'three';
import { box, group, shape, tau } from './models.ts';
import { brush, paper } from './paint.ts';

const tuft = new T.IcosahedronGeometry(1);
const drop = new T.OctahedronGeometry(1);
const lip = 5.4;

function crag() {
  const rock = new T.LatheGeometry([
    new T.Vector2(0, 0), new T.Vector2(0.93, 0), new T.Vector2(1, 0.31),
    new T.Vector2(0.84, 0.9), new T.Vector2(0.66, 1), new T.Vector2(0, 1),
  ], 8);
  const p = rock.attributes.position!;
  for (let i = 0; i < p.count; i++) {
    const a = Math.floor(i / 6) * tau / 8, y = p.getY(i);
    const radius = 1 + 0.09 * Math.cos(3 * a + y);
    p.setXYZ(i, p.getX(i) * radius + 0.13 * y, y + 0.075 * p.getX(i) * y, p.getZ(i) * radius);
  }
  const geo = rock.toNonIndexed();
  geo.computeVertexNormals();
  return geo;
}

const slab = crag();
tuft.userData.shared = drop.userData.shared = slab.userData.shared = true;

function stoneMap(seed: number) {
  const { c, dab, wash, random: r, finish } = paper(512, 384, seed);
  c.fillStyle = wash(['#f7f4d3', '#fffafa', '#f2ebee', '#dfdfee', '#9299b3']);
  c.fillRect(0, 0, 512, 384);
  for (let i = 0; i < 32; i++) {
    let x = 512 * r(), y = 280 * r();
    c.beginPath();
    c.moveTo(x, y);
    for (let j = 0; j < 5; j++) {
      x += r() * 14 - 4;
      y += r() * 35;
      c.lineTo(x, y);
    }
    c.strokeStyle = '#5138434a';
    c.lineWidth = 0.7 + r() * 1.3;
    c.stroke();
    c.lineTo(x + 8 + r() * 23, y - 50);
    c.fillStyle = i % 3 ? '#58466126' : '#fff6bd4a';
    c.fill();
  }
  for (let i = 0; i < 3200; i++)
    dab(i % 2 ? '#3c34521f' : '#fff9d044', r() * 512, r() * 384, 0.4 + r() * 3, 0.6 + r() * 2, -0.6);
  return finish(26);
}

function mossMap(seed: number) {
  const { c, dab, wash, random: r, finish } = paper(256, 128, seed);
  c.fillStyle = wash(['#fffeb2', '#ebf3dc', '#608376']);
  c.fillRect(0, 0, 256, 128);
  for (let i = 0; i < 1250; i++) {
    const x = r() * 256, y = r() * 128, size = 1 + r() * 4, angle = r() * tau;
    dab('#1c4c355e', x, y + 2, size, size * 0.62, angle);
    dab(i % 3 ? '#d9ecac69' : '#fff7a8a3', x, y, size, size * 0.6, angle);
  }
  const map = finish(8);
  map.wrapS = T.RepeatWrapping;
  return map;
}

function waterMap(seed: number) {
  const { c, dab, wash, random: r, finish } = paper(256, 768, seed);
  c.fillStyle = wash(['#497e9d', '#6db8cb', '#ecffff', '#8edaf3', '#77b7db', '#b3e3f6', '#f3ffff']);
  c.fillRect(0, 0, 256, 768);
  for (let i = 0; i < 720; i++) {
    const x = r() * 256, y = r() * 768;
    const highlight = Math.sin(x * 0.14 + Math.sin(x * 0.22)) > 0;
    dab(highlight ? '#f3ffff69' : '#18588745', x, y, 0.5 + r() * 5, 6 + r() * 102, 0.028 * (r() - 0.5));
  }
  for (let i = 0; i < 530; i++) {
    const top = i % 3 === 0;
    dab('#ffffffaa', r() * 256, top ? 250 + r() * 40 : r() * 768, r() * 1.6, 1 + r() ** 3 * 29);
  }
  return finish(8);
}

function cascade(parent: T.Group, seed: number) {
  const r = brush(seed);
  const positions: number[] = [], uv: number[] = [], colors: number[] = [], indices: number[] = [];
  for (let stream = 0; stream < 9; stream++) {
    const offset = stream ? -0.79 + (stream - 1) * 0.224 : 0;
    const width = stream ? 0.022 + 0.065 * r() : 0.9;
    const reach = stream ? 0.07 + 0.25 * r() : 0;
    const columns = stream ? 2 : 24;
    for (let row = stream ? 0 : -8; row <= 24; row++) {
      const t = row / 24, fall = Math.max(t, 0);
      const y = lip * (1 - fall * fall);
      const z = row < 0 ? -1.44 + row * 0.32 : -1.44 * (1 - t);
      for (let j = 0; j <= columns; j++) {
        const u = 2 * j / columns - 1;
        const x = offset + width * u;
        const wave = 0.052 * Math.sin(x * 15 + t * 3) + 0.018 * Math.sin(31 * x - t * 8);
        const bulge = wave * (1 - t) + reach * (1.5 - u * u * 0.5) * fall;
        const i = positions.length / 3;
        positions.push(x + 0.05 * (0.9 - Math.abs(x)) * Math.sin(x * 5) * Math.sin(t * 8) * fall,
          y + wave * Math.max(0, 1 - fall * 6), z + bulge * Math.min(1, fall * 6));
        uv.push(0.5 + x / 1.8, 2 / 3 * (1 - (row < 0 ? t * 1.5 : 0.25 * t + 0.75 * t * t)));
        const shade = stream ? 1.85 : 0.79 + wave * 4;
        colors.push(shade, shade, shade, stream ? (1 - Math.abs(u)) * (0.42 + r() * 0.53) : 0.87);
        if (row < 24 && j < columns) indices.push(i, i + columns + 1, i + 1, i + 1, i + columns + 1, i + columns + 2);
      }
    }
  }
  const geo = new T.BufferGeometry();
  geo.setAttribute('position', new T.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new T.Float32BufferAttribute(uv, 2));
  geo.setAttribute('color', new T.Float32BufferAttribute(colors, 4));
  geo.setIndex(indices);
  const water = new T.MeshBasicMaterial({
    map: typeof document === 'undefined' ? null : waterMap(seed),
    transparent: true, depthWrite: false, side: T.DoubleSide, vertexColors: true, forceSinglePass: true,
  });
  shape(parent, geo, water, 0, 0, 0).name = 'falling-water';
  // Flow follows the parabolic fall. Keep the lip and the pool fixed while
  // the streaks accelerate toward the surface and fade into the spray.
  const tint = geo.getAttribute('color');
  const flow = new Float32Array(positions.length / 3);
  for (let i = 0; i < flow.length; i++) {
    const t = Math.sqrt(Math.max(0, 1 - positions[i * 3 + 1]! / lip));
    flow[i] = t * 27 + 1.8 * Math.sin(positions[i * 3]! * 24);
  }
  return (time: number) => {
    for (let i = 0; i < flow.length; i++) {
      const shade = colors[i * 4]! * (1 + 0.18 * Math.sin(flow[i]! - 7 * time));
      tint.setXYZ(i, shade, shade, shade);
    }
    tint.needsUpdate = true;
  };
}

function whitewater(parent: T.Group, r: () => number) {
  const foam = group(parent);
  foam.name = 'plunge-pool';
  for (let i = 0; i < 46; i++) {
    const x = (r() - 0.5) * 1.84, z = r() * 0.54 - 0.14, size = 0.09 + r() * 0.17;
    shape(foam, tuft, i % 3 ? '#f0ffff' : '#b4ecff', x, 0.04, z, size, size * (1.2 - z), size * 1.4);
  }
  for (let i = 0; i < 80; i++) {
    const a = r() * Math.PI, t = r(), size = 0.009 + 0.035 * r();
    const x = 0.63 * Math.cos(a) * (1 + t), z = t * Math.sin(a);
    const spray = shape(foam, drop, '!#f3ffff', x, 0.12 + (0.9 + r() * 2.3) * t * (1 - t), z,
      size, size * (1.2 + r() * 2), size);
    spray.rotation.set((1 - 2 * t) * Math.sin(a), 0, (2 * t - 1) * Math.cos(a));
  }
  // Keep the foam streaks straddling the water plane and curling inside the rocks at ±0.94.
  for (let i = 0; i < 30; i++) {
    const a = r() * Math.PI, z = Math.sin(a) * (0.53 + 0.59 * r());
    shape(foam, drop, i % 3 ? '!#bcf2fb' : '!#ffffff', 0.89 * Math.cos(a), 0.008, z,
      0.045 + r() * 0.2, 0.012, 0.018 + r() * 0.028).rotation.y = Math.PI / 2 - a;
  }
}

export function springFalls(parent: T.Group, seed: number) {
  const r = brush(seed);
  const cliff = group(parent);
  cliff.name = 'spring-cliff';
  const stone = ['#9c8d8b', '#bea88e', '#94868a', '#c9ab8d', '#b2a196'];
  const granite = new T.MeshLambertMaterial({ map: typeof document === 'undefined' ? null : stoneMap(seed) });
  const leaves = new T.MeshLambertMaterial({ map: typeof document === 'undefined' ? null : mossMap(seed) });
  const moss = ['#37674f', '#617d39', '#91ad46', '#bbca59'];
  const ledge = (x: number, h: number, z: number, w: number, d: number) => {
    const tint = stone[Math.floor(r() * stone.length)]!;
    const rock = shape(cliff, slab, granite, x, -0.36, z, w, h + 0.36, d);
    rock.userData.tint = tint;
    rock.rotation.y = r() * 0.8 - 0.4;
    // Keep the irregular, rotated waterline rocks outside the entire curtain,
    // including the thin streams which land downstream of the main sheet.
    if (h < 1) {
      rock.updateMatrix();
      const points = slab.getAttribute('position');
      const point = new T.Vector3();
      let inset = -Infinity;
      for (let i = 0; i < points.count; i++) {
        point.fromBufferAttribute(points, i).applyMatrix4(rock.matrix);
        inset = Math.max(inset, -Math.sign(x) * point.x);
      }
      rock.position.x += Math.sign(x) * Math.max(0, inset + 0.94);
      return;
    }
    shape(cliff, tuft, leaves, x, h, z, w, 0.2, d).userData.tint = moss[2];
    const bloom = r() > 0.7;
    for (let i = 0; i < 8; i++) {
      const dx = (r() - 0.5) * w, dz = (r() - 0.38) * d;
      const size = 0.12 + r() * 0.32;
      shape(cliff, tuft, leaves, x + dx, h + 0.065, z + dz, size, size * 0.72, size).userData.tint = moss[1 + i % 3];
      if (bloom) {
        shape(cliff, tuft, i % 2 ? '#f69774' : '#ffdd86', x + dx, h + size * 0.58 + 0.08,
          z + dz + size * 0.35, 0.08, 0.06, 0.085);
      }
    }
    const edge = z + d * 0.72;
    const strands = 1 + Math.floor(r() * 3);
    for (let j = 0; j < strands; j++) {
      const length = 3 + Math.floor(10 * r());
      const start = x + w * (r() - 0.5) * 0.83;
      for (let i = 0; i < length; i++) {
        const size = 0.17 - i * 0.009;
        const leaf = shape(cliff, tuft, leaves,
          start + Math.sin(i * 2.8) * size * 0.5, h + 0.06 - 0.105 * i, edge + i * 0.026,
          size, size * 1.25, size);
        leaf.userData.tint = moss[Math.floor(r() * 4)];
        leaf.rotation.z = i * 2.43;
      }
    }
  };
  shape(cliff, slab, granite, -0.22, -0.36, -2.6, 1.84, 5.57, 1.23).userData.tint = '#4a515a';
  box(cliff, '#4d5960', 0, 2.48, -2.92, 2.24, 5.69, 2.91);
  // Set the source inside a rocky spring, with a continuous bed to the lip.
  for (const side of [-1, 1]) {
    shape(cliff, slab, granite, side * 0.65, -0.36, -4.46, 1.13, 6.17, 0.94).userData.tint = '#63655f';
  }
  for (const side of [-1, 1]) {
    ledge(side * 1.69, 5.56 + r() * 0.19, -2.61, 1.15, 1.25);
    ledge(side * 2.82, side < 0 ? 4.57 : 5.16, -2.46, 0.99, 1.17);
    ledge(side * 1.36, side < 0 ? 3.94 : 4.72, -1.43, 0.66, 0.93);
    ledge(side * 2.47, side < 0 ? 3.28 : 2.95, -1.01, 1.25, 1.05);
    ledge(side * 1.73, side < 0 ? 1.76 : 1.22, -0.44, 0.74, 0.91);
    ledge(side * 2.98, side < 0 ? 1.31 : 2.24, 0.23, 0.83, 0.82);
    for (let i = 0; i < 6; i++) {
      const size = 0.19 + 0.42 * r();
      ledge(side * (1.23 + 0.41 * i), size * (0.45 + r()), 0.23 + 0.41 * r(), size, 0.48);
    }
  }
  const flow = cascade(parent, seed);
  whitewater(parent, r);
  return flow;
}
