import { CanvasTexture, SRGBColorSpace } from 'three';

export function brush(seed: number) {
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
}

type Color = string | CanvasGradient;

export function paper(width: number, height: number, seed: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  // Every painted texture finishes with a pixel read for its grain. Keep that
  // work on the CPU instead of flushing thousands of queued GPU brush strokes
  // back to the main thread when the village first opens.
  const c = canvas.getContext('2d', { willReadFrequently: true })!;
  const random = brush(seed);
  const dab = (color: Color, x: number, y: number, rx: number, ry = rx, angle = 0) => {
    c.fillStyle = color;
    c.beginPath();
    c.ellipse(x, y, rx, ry, angle, 0, 2 * Math.PI);
    c.fill();
  };
  function wash(colors: string[], top = 0, depth = height) {
    const g = c.createLinearGradient(0, top, 0, top + depth);
    colors.forEach((v, i) => g.addColorStop(i / (colors.length - 1), v));
    return g;
  }
  function finish(grain = 12) {
    const img = c.getImageData(0, 0, width, height);
    for (let p = 0; p < img.data.length; p += 4) {
      const noise = (random() + random() - 1) * grain;
      for (let i = p; i < p + 3; i++) img.data[i] = img.data[i]! + noise;
    }
    c.putImageData(img, 0, 0);
    const t = new CanvasTexture(canvas);
    t.colorSpace = SRGBColorSpace;
    return t;
  }
  return { c, dab, wash, random, finish };
}

export function skyline(castle = true) {
  const { c, wash, random: r, finish } = paper(1536, 640, 518);
  c.fillStyle = wash(['#668fc8', '#acd0ec', '#e5e7df', '#c3cbb6']);
  c.fillRect(0, 0, 1536, 640);
  for (let j = 0; j < 12; j++) {
    const x = r() * 1536,
      y = 45 + r() * 220;
    const spread = 80 + r() * 170;
    // Fill a united silhouette once. Layering translucent radial dabs made
    // conspicuous concentric stripes instead of a continuous cloud bank.
    c.beginPath();
    for (let i = 0; i < 9; i++) {
      const u = i / 8;
      const px = x + u * spread, py = y - Math.sin(u * Math.PI) * 22 + r() * 8;
      const w = 20 + r() * 37, h = 9 + Math.sin(u * Math.PI) * (14 + r() * 17);
      c.moveTo(px + w, py);
      c.ellipse(px, py, w, h, 0, 0, Math.PI * 2);
    }
    c.fillStyle = wash(['#fff9eff2', '#fff6e9e8', '#c7d7e8b8', '#dbe7ec00'], y - 47, 72);
    c.fill();
  }
  for (let j = 0; j < 5; j++) {
    const y = 315 + 49 * j;
    c.fillStyle = wash([['#a9bed8', '#93adc8', '#839fae', '#7f9e99', '#748f75'][j]!, '#c0c8ad'], y - 50, 253);
    c.beginPath();
    c.moveTo(-2, 640);
    for (let x = 0; x < 1540; x++) {
      const v =
        y +
        Math.sin(x * 0.008 + j * 2) * 48 +
        Math.sin(x * 0.021 + j) * 15 +
        Math.sin(x * 0.057 + j * 3) * 6 +
        r() * 4;
      c.lineTo(x, v);
      if (j > 1 && r() < 0.24) c.lineTo(x + 1, v - r() * 25);
    }
    c.lineTo(1540, 640);
    c.fill();
    if (castle && j === 1) {
      for (let i = 0; i < 23; i++) {
        const x = 686 + r() * 224,
          w = 9 + r() * 23,
          y = 248 + r() * 60 - (1 - Math.abs(x - 798) / 120) * 106;
        c.fillStyle = '#fce4b5';
        c.fillRect(x, y, w, 180);
        c.fillStyle = '#cba899';
        c.fillRect(x + w * 0.58, y, w * 0.42, 180);
        c.fillStyle = '#7d8591';
        c.beginPath();
        c.moveTo(x - 4, y);
        c.lineTo(x + w / 2, y - w * 1.52);
        c.lineTo(x + w + 4, y);
        c.fill();
        for (let k = 0; k < 3; k++) c.fillRect(x + w * 0.3, y + 6 + k * 16, 3, 7);
        c.fillRect(x + w / 2, y - w * 1.52 - 14, 1, 17);
        c.fillStyle = '#df734d';
        c.fillRect(x + w / 2, y - w * 1.52 - 14, 14, 5);
      }
    }
  }
  return finish(3);
}

export function meadow() {
  const { c, dab, wash, random: r, finish } = paper(1536, 1536, 330);
  c.fillStyle = wash(['#488170', '#aab657', '#a5be60', '#60894b', '#335950']);
  c.fillRect(0, 0, 1536, 1536);
  c.translate(768, 512);
  c.scale(64, 64);
  for (let j = 0; j < 6800; j++)
    dab(
      j % 3 ? '#e9e87128' : '#30635130',
      r() * 24 - 12,
      r() * 24 - 8,
      0.1 + r() * 0.47,
      0.02 + r() * 0.16,
      r() - 0.52,
    );
  const lanes = [
    'M -2 16 C -8 9 5 8 -2.5 4 S 1.8 2 -3.9 -1.6 Q -5 -2 -4.6 -4.9',
    'M 0 6 C -1 2 6 5 3.9 1 S 5.2 -1.5 4.5 -4.9',
    'M -11 3 C -4 -2 -4.7 1.7 -.2 -.4 S 5 .8 10 3',
    'M 0 -.4 C 3 -4 -3 -2.6 .3 -9',
  ].map((s) => new Path2D(s));
  c.lineCap = 'round';
  for (const [w, col] of [
    [1.69, '#879342'],
    [1.53, '#cb995e'],
    [1.39, '#ebbb7a'],
    [1.14, '#f5cc8b'],
  ] as const) {
    c.lineWidth = w;
    c.strokeStyle = col;
    lanes.forEach((p) => c.stroke(p));
  }
  for (let j = 0; j < 7200; j++) {
    const x = r() * 24 - 12,
      z = r() * 24 - 8;
    if (lanes.some((p) => c.isPointInStroke(p, x * 64 + 768, z * 64 + 512))) {
      const w = 0.037 + 0.157 * r();
      dab('#c48c5266', x, z, w, w * 0.53);
      dab('#ffdfa15e', x, z - 0.023, w, w * 0.46);
    } else dab(j % 2 ? '#eff49d70' : '#60873592', x, z, 0.013, 0.024 + 0.089 * r(), r() - 0.5);
  }
  return finish(24);
}

export function shingles(colors: readonly string[]) {
  const { c, dab, random: r, finish } = paper(768, 512, 21);
  c.fillStyle = colors[0]!;
  c.fillRect(0, 0, 768, 512);
  for (let row = 11; row >= -2; row--) {
    const w = 768 / (row < 4 ? 14 : 24);
    for (let x = -w + ((row % 2) * w) / 2; x < 768 + w; x += w) {
      const y = 44 * row + r() * 9;
      c.fillStyle = colors[Math.floor(r() * colors.length)]!;
      c.strokeStyle = '#43223965';
      c.lineWidth = 2;
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + w, y);
      c.lineTo(x + w, y + 51);
      c.quadraticCurveTo(x + w * 0.6, y + 76, x, y + 55);
      c.closePath();
      c.fill();
      c.stroke();
      for (let i = 0; i < 9; i++)
        dab(
          i % 3 ? '#ffffff16' : '#47152722',
          x + w * r(),
          y + 17 + r() * 35,
          0.3 + r() * 1.8,
          4 + r() * 10,
          0.11,
        );
      dab('#ffecbe5c', x + w * 0.4, y + 58, w * 0.24, 1.6, 0.13);
    }
  }
  return finish(26);
}

export function leaves(palette: readonly string[]) {
  const { c, dab, random: r, finish } = paper(256, 224, 124);
  for (let i = 0; i < 740; i++) {
    const theta = i * 2.4,
      radius = Math.sqrt(r());
    const x = 128 + 100 * Math.cos(theta) * radius;
    const y = 112 + 84 * Math.sin(theta) * radius;
    const tone = Math.min(
      palette.length - 1,
      Math.max(0, Math.floor((1 - y / 220 - x / 780 + r() * 0.32) * palette.length)),
    );
    for (let j = 0; j < 4; j++) {
      const w = 3 + r() * 10;
      dab(palette[tone]!, x + r() * 15 - 8, y + r() * 15 - 7, w, w * (0.35 + r() * 0.55), r() * 2.5 - 1.25);
    }
  }
  return finish(18);
}
