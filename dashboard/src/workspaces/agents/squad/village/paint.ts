import { CanvasTexture, SRGBColorSpace } from 'three';

function advance(seed: number) {
  return (Math.imul(1664525, seed) + 1013904223) >>> 0;
}

export function brush(seed: number) {
  return () => (seed = advance(seed)) / 4294967296;
}

function addGrain(data: Uint8ClampedArray, grain: number, seed: number) {
  for (let p = 0; p < data.length; p += 4) {
    const first = advance(seed);
    seed = advance(first);
    const noise = ((first + seed) / 4294967296 - 1) * grain;
    data[p] = data[p]! + noise;
    data[p + 1] = data[p + 1]! + noise;
    data[p + 2] = data[p + 2]! + noise;
  }
  return seed;
}

type Color = string | CanvasGradient;

export function paper(width: number, height: number, seed: number,
  canvas: HTMLCanvasElement | OffscreenCanvas = document.createElement('canvas')) {
  canvas.width = width;
  canvas.height = height;
  // Every painted texture finishes with a pixel read for its grain. Keep that
  // work on the CPU instead of flushing thousands of queued GPU brush strokes
  // back to the main thread when the village first opens.
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Could not create a canvas for Bramblewick paint');
  const c = context;
  const random = () => (seed = advance(seed)) / 4294967296;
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
    seed = addGrain(img.data, grain, seed);
    c.putImageData(img, 0, 0);
    const t = new CanvasTexture(canvas);
    t.colorSpace = SRGBColorSpace;
    return t;
  }
  return { c, dab, wash, random, finish };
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
