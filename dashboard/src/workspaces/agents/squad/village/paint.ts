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

export function leaves(palette: readonly string[]) {
  const { dab, random: r, finish } = paper(256, 224, 124);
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
