import * as T from 'three';
import { squadHash } from '../layout.ts';
import { atlas } from './atlas.ts';
import { buildHome } from './architecture.ts';
import { estateSlots, folderLandmark } from './estateLayout.ts';
import { brush } from './paint.ts';
import { fileStreet, flag, folderBuilding, treeAt } from './fileStreet.ts';
import { ball, batch, box, disc, dispose, group, v } from './models.ts';
import { weather } from './overgrowth.ts';
import { region } from './region.ts';
import type { Plot } from './Repository.tsx';

export function estate(canvas: HTMLCanvasElement, seed: number) {
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'low-power',
  });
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
  let overview = false;
  let prior: T.Group | undefined;
  let districts: ReadonlyMap<string, number> = new Map();
  let street: ReadonlyMap<string, number> = new Map();
  const anchors = new Map<string, { x: number; y: number; size: number }>();
  let frame = 0;
  let focus: string | null = null;
  let view = { x: 0, y: 0, zoom: 1 };
  let width = 0,
    height = 0;
  function settle(animate: boolean) {
    cancelAnimationFrame(frame);
    const anchor = focus && anchors.get(focus);
    const target = anchor
      ? { x: anchor.x, y: anchor.y, zoom: Math.max(1, Math.min(width, height) / (9.35 * anchor.size)) }
      : { x: 0, y: 0, zoom: 1 };
    const origin = view;
    const start = performance.now();
    const moving =
      animate && !document.hidden && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    function step(now: number) {
      const t = moving && !document.hidden ? Math.min(1, Math.max(0, (now - start) / 310)) : 1;
      const k = t * t * (3 - 2 * t);
      const x = origin.x + (target.x - origin.x) * k;
      const y = origin.y + (target.y - origin.y) * k;
      const zoom = origin.zoom + (target.zoom - origin.zoom) * k;
      view = { x, y, zoom };
      camera.left = x - width / (2 * zoom);
      camera.right = x + width / (2 * zoom);
      camera.top = y + height / (2 * zoom);
      camera.bottom = y - height / (2 * zoom);
      camera.updateProjectionMatrix();
      renderer.render(scene, camera);
      if (t < 1) frame = requestAnimationFrame(step);
    }
    step(start);
  }
  function draw() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2, 1600 / Math.max(w, h)));
    renderer.setSize(w, h, false);
    width = Math.max(21.5, (24 * w) / h);
    height = (width * h) / w;
    anchors.clear();
    if (prior) dispose(prior);
    const town = group(scene);
    prior = town;
    const signs = canvas.parentElement?.querySelectorAll<HTMLButtonElement>('button[data-plot]');
    function placeSign(index: number, x: number, z: number) {
      const sign = signs?.[index];
      if (!sign) return;
      sign.style.setProperty('--plot-x', (0.5 + x / width) * 100 + '%');
      sign.style.setProperty('--plot-y', (0.5 + (z * Math.sin(pitch)) / height) * 100 + '%');
      sign.dataset.positioned = 'true';
    }
    if (overview) {
      const capacity = Math.max(6, plots.length);
      districts = estateSlots(plots.map((plot) => plot.key), capacity, districts);
      const chart = atlas(capacity, seed, v(), width, height / Math.sin(pitch));
      town.add(chart.surface);
      const buildings = group(town);
      for (const [index, plot] of plots.entries()) {
        const position = chart.positions[districts.get(plot.key)!]!;
        const marker = group(buildings, position.x, 0, position.z);
        marker.name = plot.key;
        const entry = plot.entry!;
        const stamp = squadHash(plot.key) ^ seed;
        const landmark = folderLandmark(entry);
        const size = chart.scale * landmark.scale;
        marker.scale.setScalar(size);
        anchors.set(plot.key, {
          x: position.x,
          y: 1.14 * size - position.z * Math.sin(pitch),
          size,
        });
        folderBuilding(marker, landmark, stamp);
        if (entry.changed) flag(marker, entry.changed);
        placeSign(index, position.x, position.z);
      }
      batch(buildings);
      settle(false);
      return;
    }
    if (plots[0]?.entry) {
      const sites = fileStreet(
        town,
        plots.map((plot) => plot.entry!),
        seed,
        width,
        height / Math.sin(pitch),
        street,
      );
      street = new Map(sites.map(({ entry, slot }) => [entry.path, slot]));
      for (const [index, { entry, x, z, size }] of sites.entries()) {
        anchors.set(entry.path, { x, y: 1.19 * size - z * Math.sin(pitch), size });
        placeSign(index, x, z);
      }
      batch(town);
      settle(false);
      return;
    }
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
      anchors.set(plot.key, { x, y: 1.14 - z * Math.sin(pitch), size: 1 });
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
      const building = buildHome(garden, plot.tip?.worktree ? 'mill' : 'cottage', stamp, 0, false);
      weather(building, plot.level, 'home');
      if (plot.tip?.current) flag(garden);
      for (const s of [-1, 1]) {
        const size = 0.8 + ((stamp >>> (s > 0 ? 5 : 10)) % 10) / 20;
        treeAt(hill, land, s * 2.57, -1.5, stamp, size);
      }
      if (index % 2) bridge(0, z, dx - 3.42, true);
      if (index >= 2) bridge(x, 0.23, dz - 3.42, false);
    }
    batch(town);
    settle(false);
  }
  const resize = new ResizeObserver(draw);
  resize.observe(canvas);
  return {
    paint(next: readonly Plot[], showOverview: boolean) {
      plots = next;
      overview = showOverview;
      draw();
    },
    focus(key: string | null) {
      if (key === focus) return;
      focus = key;
      settle(true);
    },
    close() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      dispose(scene);
      renderer.dispose();
    },
  };
}
