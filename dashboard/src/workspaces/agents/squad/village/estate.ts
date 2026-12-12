import * as T from 'three';
import { squadHash } from '../layout.ts';
import { buildHome } from './architecture.ts';
import { workshop } from './history.ts';
import { brush } from './paint.ts';
import { foliage } from './town.ts';
import { ball, batch, box, disc, dispose, group, point, v } from './models.ts';
import { weather } from './overgrowth.ts';
import { region } from './region.ts';
import type { Plot } from './Repository.tsx';

// Keep the camera orthographic and the four signs on a predictable grid, even
// on a narrow split pane. Each cluster represents siblings in one directory.
export function estate(canvas: HTMLCanvasElement, seed: number) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' });
  const light = new T.DirectionalLight(0xffe2ac, 2.3);
  light.position.set(-12, 26, 16);
  const scene = new T.Scene();
  scene.add(light, new T.HemisphereLight(0xfff3d6, 0xffcac7, 1.77));
  const camera = new T.OrthographicCamera(-15, 15, 15, -15, 0.1, 200);
  const pitch = 0.68;
  camera.position.set(0, Math.sin(pitch) * 60, Math.cos(pitch) * 60);
  camera.lookAt(v());
  const land = region(seed);
  let plots: readonly Plot[] = [];
  let prior: T.Group | undefined;
  function draw() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 1600 / Math.max(w, h)));
    renderer.setSize(w, h, false);
    const width = Math.max(21.5, (24 * w) / h),
      height = (width * h) / w;
    Object.assign(camera, { left: -width / 2, right: width / 2, top: height / 2, bottom: -height / 2 });
    camera.updateProjectionMatrix();
    if (prior) dispose(prior);
    const town = group(scene);
    prior = town;
    const dx = width / 4,
      dz = height / 4 / Math.sin(pitch);
    const random = brush(seed);
    for (let i = 0; i < 180; i++) {
      const x = (random() - 0.5) * width,
        z = (random() - 0.5) * dz * 4;
      ball(town, i % 4 ? '!#80c8bd' : '!#bfe6c9', x, -0.53, z, 0.06 + random() * 0.26, 0.014, 0.024);
    }
    function bridge(x: number, z: number, span: number, across: boolean) {
      const pier = group(town, x, 0, z);
      if (!across) pier.rotation.y = Math.PI / 2;
      const count = Math.ceil(span / 0.38);
      for (let j = -count; j <= count; j++) {
        const y = 0.13 + 0.16 * (1 - (j / count) ** 2);
        box(pier, j % 2 ? '#985134' : '#d2894b', j * 0.38, y, 0, 0.365, 0.14, 1.23);
        if (j % 4 === 0)
          for (const side of [-1, 1]) {
            disc(pier, '#653729', j * 0.38, y + 0.06, side * 0.56, 0.085, 0.74);
            disc(pier, '#fbd593', j * 0.38, y + 0.4, side * 0.56, 0.102, 0.08);
          }
      }
    }
    for (const [index, plot] of plots.entries()) {
      const stamp = squadHash(plot.key) ^ seed;
      const side = index % 2 ? 1 : -1;
      const x = side * dx,
        z = (index < 2 ? -dz : dz) + 0.23;
      const hill = group(town, x, 0, z);
      for (const [color, y, r] of [
        ['#2a636d', -0.31, 4.26],
        ['#6abbb5', -0.23, 4.14],
        ['#ffe09e', -0.12, 3.95],
        [land.grass[2]!, 0, 3.75],
      ] as const)
        disc(hill, color, 0, y, 0, r, 0.18);
      ball(hill, '#654030', 0.13, 0.076, -0.28, 2.51, 0.039, 1.76);
      for (let i = 0; i < 24; i++) {
        const a = random() * Math.PI * 2;
        const x = 3.14 * Math.cos(a),
          z = 3.14 * Math.sin(a);
        if (Math.abs(x) < 0.94 || Math.abs(z) < 0.94) continue;
        ball(hill, i % 2 ? '#7c9e45' : '#4a7943', x, 0.22, z, 0.34, 0.32, 0.33);
        ball(hill, i % 3 ? '#ffe38f' : '#fc885c', x, 0.48, z + 0.11, 0.095);
      }
      const garden = group(hill, 0, 0.1, -0.32);
      garden.rotation.y = -side * 0.21;
      if (plot.entry && !plot.entry.folder) {
        // Individual files are vellum folios on reading stands.
        box(garden, '#6b4438', 0, 0.62, 0, 3.65, 1.18, 1.96);
        const book = group(garden, 0, 1.86, 0);
        book.rotation.x = 0.72;
        box(book, '#b35639', 0, 0, 0, 3.84, 0.32, 2.41);
        for (const s of [-1, 1]) {
          const leaf = group(book, s * 0.92, 0.24, 0);
          leaf.rotation.z = s * 0.105;
          box(leaf, '#ffe4a7', 0, 0, 0, 1.78, 0.26, 2.2);
          for (let j = 0; j < 6; j++)
            box(
              leaf,
              j < 1 ? '#ab5133' : '#795842',
              0,
              0.14,
              -0.75 + j * 0.27,
              j === 5 ? 0.8 : 1.33,
              0.03,
              0.055,
            );
        }
      } else {
        const style = plot.entry
          ? workshop(plot.entry.path + '/item' + plot.entry.extension, stamp)
          : plot.tip?.worktree
            ? 'mill'
            : 'cottage';
        const files = plot.entry?.files ?? 1;
        const building = buildHome(
          garden,
          style,
          stamp,
          files >= 100 ? 3 : files >= 25 ? 2 : files >= 5 ? 1 : 0,
          false,
        );
        weather(building, plot.level, 'home');
      }
      if (plot.tip?.current || plot.entry?.changed) {
        box(garden, '#714331', 2.31, 1.74, 1.26, 0.09, 3.48, 0.09);
        box(garden, '!#ffcd47', 2.77, 3.06, 1.26, 0.93, 0.58, 0.08);
      }
      for (const s of [-1, 1]) {
        const size = 0.8 + ((stamp >>> (s > 0 ? 5 : 10)) % 10) / 20;
        const tree = group(hill, s * 2.57, 0, -1.5);
        disc(tree, '#664130', 0, 0.72, 0, 0.14, 1.42);
        const leaves = foliage[land.crowns[(stamp >>> 8) % 4]!]!;
        if (land.tree === 1) {
          for (let j = 0; j < 3; j++)
            point(tree, leaves[j + 1]!, 0, (1.4 + j * 0.53) * size, 0, (1 - j * 0.18) * size, 1.68 * size);
        } else {
          for (let j = 0; j < 8; j++) {
            const dx = Math.cos(j * 2.4) * 0.57,
              dz = Math.sin(j * 2.4) * 0.57;
            ball(
              tree,
              leaves[1 + Math.floor(j / 2)]!,
              dx,
              (1.31 + j * 0.19) * size,
              dz,
              0.72,
              land.tree === 2 ? 1.08 : 0.81,
              0.74,
            );
          }
        }
      }
      if (index % 2) bridge(0, z, dx - 3.42, true);
      if (index >= 2) bridge(x, 0.23, dz - 3.42, false);
    }
    batch(town);
    renderer.render(scene, camera);
  }
  const resize = new ResizeObserver(draw);
  resize.observe(canvas);
  return {
    paint(next: readonly Plot[]) {
      plots = next;
      draw();
    },
    close() {
      resize.disconnect();
      dispose(scene);
      renderer.dispose();
    },
  };
}
