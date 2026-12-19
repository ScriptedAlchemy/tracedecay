import { Color } from 'three';
import { brush, paper } from './paint.ts';

const tau = Math.PI * 2;

export function paintSky(canvas?: HTMLCanvasElement | OffscreenCanvas) {
  const { c, dab, wash, random: r, finish } = paper(2048, 1024, 182, canvas);
  c.scale(2 / 3, 2 / 3);
  const air = c.createLinearGradient(0, 0, 0, 1536);
  ([[0, '#2b5aae'], [0.17, '#3670cc'], [0.31, '#4b92ea'], [0.4, '#72b4fb'], [0.455, '#a8d4fd'],
    [0.485, '#dbe9f6'], [0.5, '#ffe3c6'], [0.53, '#fdd9bb'], [0.62, '#f8e7d3'], [1, '#efe3d4']] as const)
    .forEach(([at, color]) => air.addColorStop(at, color));
  c.fillStyle = air;
  c.fillRect(0, 0, 3072, 1536);
  const around = (x: number, reach: number, draw: (x: number) => void) => {
    for (const o of [-3072, 0, 3072]) if (Math.abs(x + o - 1536) < 1536 + reach) draw(x + o);
  };
  const sun = 1600;
  const glow = (x: number, y: number, radius: number, stretch: number, colors: string[]) =>
    around(x, radius * stretch, (cx) => {
      c.save();
      c.translate(cx, y);
      c.scale(stretch, 1);
      const g = c.createRadialGradient(0, 0, 0, 0, 0, radius);
      colors.forEach((v, i) => g.addColorStop(i / (colors.length - 1), v));
      c.fillStyle = g;
      c.fillRect(-radius, -radius, 2 * radius, 2 * radius);
      c.restore();
    });
  glow(sun, 760, 420, 3.2, ['#fff4d6b8', '#ffdcb85c', '#ffcfa81c', '#ffcfa800']);
  glow(sun - 1536, 750, 300, 3.6, ['#e6cdf05e', '#d8c3ee26', '#d8c3ee00']);
  glow(sun, 540, 520, 1.6, ['#fff6e030', '#fff6e000']);
  for (let n = 0; n < 24; n++) {
    const x = r() * 3072, y = 210 + r() * 330, len = 180 + r() * 380, tilt = r() * 0.14 - 0.07;
    const strokes = Array.from({ length: 20 }, () =>
      [r() - 0.5, (r() - 0.5) * 16, 0.1 + r() * 0.22, 1.5 + r() * 5] as const);
    around(x, len, (cx) => strokes.forEach(([u, dy, w, h], j) =>
      dab(j % 3 ? '#ffffff17' : '#ffeedd21', cx + u * len, y + u * len * tilt + dy, len * w, h, tilt)));
  }
  for (let n = 0; n < 40; n++) {
    const x = r() * 3072, y = 702 + r() * 62, w = 110 + r() * 300, h = 4 + r() * 9;
    around(x, w, (cx) => {
      dab('#c7b6e138', cx, y + h * 0.7, w, h);
      dab('#ffe8d24d', cx + w * 0.08, y, w * 0.75, h * 0.55);
    });
  }
  const tint = (a: string, b: string, t: number) =>
    '#' + new Color(a).lerp(new Color(b), Math.max(0, Math.min(1, t))).getHexString();
  const clouds = Array.from({ length: 26 }, (_, n) =>
    ({ x: (n + r() * 0.7) * 3072 / 26, y: 590 + r() * 165, size: 0.3 + r() * r() * 1.2 }))
    .sort((a, b) => b.y - a.y);
  for (const { x, y, size } of clouds) {
    const w = 250 * size * (1.6 - (y - 590) / 330), h = 112 * size, far = (y - 590) / 165;
    const lit = 0.5 + 0.5 * Math.cos((x - sun) / 3072 * tau);
    const toward = Math.sin((sun - x) / 3072 * tau) < 0 ? -1 : 1;
    const puffs = Array.from({ length: Math.round(10 + size * 14) }, () => {
      const u = r() - 0.5, dome = Math.sqrt(Math.max(0, 1 - 4 * u * u));
      const radius = h * (0.16 + 0.3 * dome) * (0.75 + r() * 0.5);
      return { px: x + u * w, py: y - radius * 0.5 - dome * h * (0.15 + r() * 0.4), radius };
    });
    const shade = tint(tint('#a9b6e0', '#c4a9cf', far * 0.8 + lit * 0.2), '#e9ccd2', far * 0.35);
    const belly = tint(tint('#dce6fb', '#ffd7c2', far + lit * 0.35), '#f4ead8', 0.15);
    const crest = tint('#fffdf8', '#fff1d8', lit * 0.6 + far * 0.3);
    around(x, w, (cx) => {
      const dx = cx - x;
      c.save();
      c.beginPath();
      c.rect(0, 0, 3072, y + h * 0.07);
      c.clip();
      for (const { px, py, radius } of puffs) dab('#ffffff0d', px + dx, py, radius * 1.2, radius * 1.05);
      c.fillStyle = wash([shade + 'cc', shade + 'f2'], y - h, h);
      for (const { px, py, radius } of puffs) {
        c.beginPath();
        c.ellipse(px + dx, py + radius * 0.2, radius * 1.12, radius * 0.92, 0, 0, tau);
        c.fill();
      }
      const body = wash([crest + 'fa', crest + 'f0', belly + 'dd', belly + '00'], y - h * 1.05, h * 1.1);
      for (const { px, py, radius } of puffs)
        dab(body, px + dx - toward * radius * 0.16, py - radius * 0.16, radius * 0.94, radius * 0.8);
      for (const { px, py, radius } of puffs)
        if (py < y - h * 0.3)
          dab(tint('#fffaf0', '#fff0d0', lit) + Math.round(80 + lit * 120).toString(16),
            px + dx - toward * radius * 0.34, py - radius * 0.4, radius * 0.52, radius * 0.38);
      c.restore();
      dab(belly + '55', cx, y + h * 0.04, w * 0.5, h * 0.07);
    });
  }
  return finish(3);
}

export function paintPaving(seed: number, canvas?: HTMLCanvasElement | OffscreenCanvas) {
  const size = 1024, rows = 20;
  const { c, dab, finish, random: r } = paper(size, size, seed, canvas);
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
  return finish(21);
}
