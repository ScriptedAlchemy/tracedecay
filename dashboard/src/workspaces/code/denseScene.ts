import type { SceneFrame } from '../../viz/scene/Stage';
import { editorLocation } from './instrumentGraph';
import { displayName } from './hubs';
import { optic, chassis, type Point } from './instrumentOptics';
import { home, type Camera } from './instrumentScene';
import type { Junction } from './callFlow';
import type { DenseGraph } from './denseGraph';

const turn = Math.PI * 2;
type Polar = (angle: number, radius: number, elevation?: number) => Point;

function ring(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number,
  color: string | CanvasGradient, weight: number) {
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, 0, 0, turn);
  ctx.strokeStyle = color;
  ctx.lineWidth = weight;
  ctx.stroke();
}

function band(ctx: CanvasRenderingContext2D, project: Polar, angle: number, arc: number,
  inner: number, outer: number, lift: number) {
  ctx.beginPath();
  const steps = Math.ceil(arc * 24);
  for (const [radius, sign] of [[outer, 1], [inner, -1]] as const) {
    for (let i = 0; i <= steps; i++) {
      const p = project(angle + sign * (i / steps - .5) * arc, radius, lift);
      ctx.lineTo(p.x, p.y);
    }
  }
  ctx.closePath();
}

function legend(ctx: CanvasRenderingContext2D, width: number, x: number, y: number, text: string,
  accent: string, maxWidth: number) {
  ctx.font = '600 13px system-ui';
  const max = Math.min(maxWidth, width - 22);
  if (ctx.measureText(text).width > max) {
    text = text.slice(0, Math.floor(max / 7));
    while (text && ctx.measureText(text + '…').width > max) text = text.slice(0, -1);
    text += '…';
  }
  const w = ctx.measureText(text).width + 16;
  x = Math.max(w / 2 + 2, Math.min(width - w / 2 - 2, x));
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - 12, w, 24, 5);
  const metal = ctx.createLinearGradient(0, y - 12, 0, y + 12);
  metal.addColorStop(0, '#223545');
  metal.addColorStop(1, '#030c11');
  ctx.fillStyle = metal; ctx.fill();
  ctx.strokeStyle = accent + '90'; ctx.lineWidth = 1; ctx.stroke();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = accent;
  ctx.fillText(text, x, y);
}

export function denseScene(frame: SceneFrame, graph: DenseGraph, camera: Camera, junction?: Junction) {
  const { width, height, ctx, ease, hover, hit } = frame;
  const { pin, fibers, points, colors, sectors } = graph;
  const zoom = ease('dense-zoom', camera.zoom, 320);
  const spin = ease('dense-spin', camera.roll - home.roll, 130);
  const tilt = ease('dense-tilt', camera.tilt, 130);
  const rx = width * .48 * zoom;
  const ry = height * .448 * zoom * Math.min(1.055, tilt / home.tilt);
  const size = Math.min(rx, ry);
  const cx = width * .5 + ease('dense-x', camera.x, 125) * width;
  const cy = height * .495 + ease('dense-y', camera.y, 125) * height;
  const depth = Math.sqrt(1 - tilt * tilt) * size;
  const polar: Polar = (angle, radius, lift = 0) => {
    const v = Math.sin(angle + spin) * radius;
    const lens = 1 + .054 * v;
    return { x: cx + rx * radius * Math.cos(angle + spin) * lens,
      y: cy + ry * v * lens - depth * lift };
  };
  chassis(frame, (x, y, z = 0) => ({ x: cx + x * rx, y: cy + y * ry - z * .4 }));
  const selected = hover?.startsWith('lens:') ? graph.nodes.get(hover.slice(5)) : undefined;
  const lookup = new Map(points.map(p => [p.node.id, p]));
  const elevation = (s: DenseGraph['sectors'][number]) => .024 + (s.outer - .69) * .36;
  const positions = new Map<string, Point>();
  for (const p of points) positions.set(p.node.id, polar(p.angle, p.radius, elevation(p.sector)));
  // Light a long measured connection. Its nameplate opens the same
  // junction that the overview lever selects.
  let active = fibers.get(hover ?? '');
  const attentive = !!active || !!selected && selected !== pin;
  if (!attentive && !selected && junction && zoom === 1) {
    let best = 0;
    for (const link of [...junction.incoming, ...junction.outgoing]) {
      const a = positions.get(link.from.id), b = positions.get(link.to.id);
      if (!a || !b) continue;
      const span = Math.hypot(a.x - b.x, a.y - b.y);
      if (span > best) { active = link; best = span; }
    }
  }
  const focusBank = lookup.get(selected?.id ?? '')?.sector ??
    (active && (lookup.get(active.from.id) ?? lookup.get(active.to.id))?.sector);
  const scale = size / Math.sqrt(Math.max(1, points.length));
  const bead = Math.max(2, Math.min(13, scale * .34));
  const hot = new Set<string>();
  const sheen = ctx.createLinearGradient(cx - rx, cy - ry, cx + rx, cy + ry);
  ['#324356', '#bccdd5', '#506c7a', '#152435', '#7c9ca9', '#273440', '#dac8a2'].forEach(
    (color, i) => sheen.addColorStop(i / 6, color));
  function stroke(color: string | CanvasGradient, gauge: number) {
    ctx.strokeStyle = color;
    ctx.lineWidth = gauge;
    ctx.stroke();
  }
  const well = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(rx, ry));
  well.addColorStop(0, '#030912');
  well.addColorStop(.62, '#08131cef');
  well.addColorStop(1, '#07152210');
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx * .94, ry * .93, 0, 0, turn);
  ctx.fillStyle = well; ctx.fill();
  stroke('#010910', 5); stroke(sheen, 1);

  // Each raised bank holds one sequence of declarations. Its colored stem
  // ends at the hub's socket ring, keeping the lens clear at every tilt.
  for (const s of sectors) {
    const { angle, arc, inner, outer, color } = s;
    const lift = elevation(s);
    const span = arc - Math.min(.021, arc * .15);
    band(ctx, polar, angle, span, inner, outer, 0);
    ctx.save();
    ctx.shadowColor = '#000';
    ctx.shadowOffsetY = 4;
    ctx.shadowBlur = 7;
    ctx.fillStyle = '#020812'; ctx.fill(); stroke('#020913', 3);
    ctx.restore();
    band(ctx, polar, angle, span, inner, outer, lift * .5);
    ctx.fillStyle = '#212f3a'; ctx.fill(); stroke('#557080', 1);
    band(ctx, polar, angle, span, inner, outer, lift);
    const a = polar(angle, outer, lift);
    const b = polar(angle, inner, lift);
    const finish = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
    finish.addColorStop(0, '#324558');
    finish.addColorStop(.15, '#1b2c3a');
    finish.addColorStop(.65, '#08131d');
    finish.addColorStop(1, '#152632');
    ctx.fillStyle = finish; ctx.fill(); stroke('#000a11', 3); stroke(sheen, 1);
    if (hover && s.group === focusBank?.group) stroke(color, 2.2);
    band(ctx, polar, angle, span * .91, outer - .009, outer, lift);
    ctx.fillStyle = color + 'aa'; ctx.fill();
    if (!s.group.kind) continue;
    const foot = polar(angle - .11, .32);
    const bridge = polar(angle - .07, .39);
    const root = polar(angle, .46, lift);
    ctx.beginPath();
    ctx.moveTo(foot.x, foot.y);
    ctx.quadraticCurveTo(bridge.x, bridge.y, root.x, root.y);
    const gauge = Math.max(1, Math.min(6, Math.sqrt(s.rows.length) * zoom));
    stroke('#030b13', gauge + 2);
    stroke(color + '45', gauge);
    stroke(color + '77', .8);
  }

  let readout = selected && [displayName(selected), selected.kind, editorLocation(selected) ?? selected.id].join(' · ');
  // Register in stable order even while the highlighted path is redrawn last.
  const litPaths: Array<() => void> = [];
  for (const fiber of fibers.values()) {
    const { id, from, to, sites } = fiber;
    const lit = active === fiber || selected && selected !== pin && (from === selected || to === selected);
    const kind = sites[0]!.kind;
    const color = colors.get(kind)!;
    const direct = from === pin || to === pin;
    const p = lookup.get((from === pin ? to : from).id);
    const q = lookup.get(to.id);
    const socket = polar((p?.sector.angle ?? 0) - .11, .322);
    const a = positions.get(from.id) ?? socket;
    const b = positions.get(to.id) ?? socket;
    let start: Point, end: Point;
    if (from === to) {
      start = { x: a.x + 4 * bead, y: a.y - 5 * bead };
      end = { x: a.x - 4 * bead, y: a.y - 5 * bead };
    } else if (direct && p) {
      const bridge = polar(p.sector.angle - .07, .40);
      const root = polar(p.sector.angle, .49, elevation(p.sector));
      [start, end] = from === pin ? [bridge, root] : [root, bridge];
    } else if (p && q) {
      const delta = Math.atan2(Math.sin(q.angle - p.angle), Math.cos(q.angle - p.angle));
      const bow = Math.min(.75, Math.abs(delta) * .38);
      start = polar(p.angle + Math.sign(delta) * bow, .90);
      end = polar(q.angle - Math.sign(delta) * bow, .90);
    } else continue;
    const path = Array.from({ length: 17 }, (_, i) => {
      const t = i / 16;
      const u = 1 - t;
      const k = u * u * u, l = 3 * u * u * t, m = 3 * u * t * t, n = t * t * t;
      return { x: a.x * k + start.x * l + end.x * m + b.x * n,
        y: a.y * k + start.y * l + end.y * m + b.y * n };
    });
    const mid = path[8]!;
    const label = displayName(from) + ' → ' + kind + ' → ' + displayName(to);
    if (active === fiber) readout = kind === 'calls' ? displayName(from) + ' calls ' + displayName(to) : label;
    hit(id, label, mid.x - 3, mid.y - 3, 6, 6, { points: path, radius: 2 });
    const trace = () => {
      ctx.beginPath(); ctx.moveTo(a.x, a.y);
      ctx.bezierCurveTo(start.x, start.y, end.x, end.y, b.x, b.y);
    };
    if (lit) {
      hot.add(from.id); hot.add(to.id);
      litPaths.push(() => {
        trace();
        stroke('#030b12', 9);
        stroke(color + '66', 7);
        stroke(color, 2.8);
        stroke('#ffffd6', 1.2);
        if (from === to) return;
        ctx.save();
        ctx.translate(mid.x, mid.y);
        ctx.rotate(Math.atan2(b.y - a.y + end.y - start.y, b.x - a.x + end.x - start.x));
        ctx.beginPath(); ctx.moveTo(6, 0); ctx.lineTo(-5, -4); ctx.lineTo(-5, 4); ctx.closePath();
        ctx.fillStyle = '#fffde4'; ctx.fill();
        ctx.restore();
      });
    } else {
      trace();
      stroke(color + (attentive ? '12' : direct ? '30' : 'ad'), Math.min(2, (direct ? .78 : 1.22) + Math.log2(sites.length) * .4));
    }
  }
  for (const paint of litPaths) paint();
  const labels: { text: string; x: number; y: number }[] = [];
  for (const { node, color } of points) {
    const { x, y } = positions.get(node.id)!;
    const lit = hot.has(node.id) || node === selected;
    const radius = bead * (lit ? 1.38 : 1) * (1 + (y - cy) / ry * .17);
    ctx.beginPath();
    if (node.kind === 'endpoint only') ctx.rect(x - radius, y - radius, radius * 2, radius * 2);
    else ctx.arc(x, y, radius, 0, turn);
    ctx.fillStyle = '#05101b'; ctx.fill();
    stroke('#020910', radius * .7);
    stroke(lit ? '#fff8c9' : sheen, Math.max(1, radius * .22));
    if (radius > 4 && node.kind !== 'endpoint only') frame.sprite('lens', x, y, radius * 2);
    ctx.beginPath(); ctx.arc(x, y, radius * .55, 0, turn);
    ctx.fillStyle = lit ? '#fff' : color; ctx.fill();
    const h = Math.min(11, bead * 1.28);
    hit('lens:' + node.id, [displayName(node), node.kind, editorLocation(node) ?? node.id].join(' · '),
      x - h, y - h, 2 * h, 2 * h);
    if (node === selected || active && lit || selected && lit && hot.size <= 6) labels.push({ text: displayName(node), x, y });
  }

  const r = Math.max(16, size * .17);
  const wellX = rx * .315;
  const wellY = ry * .315;
  const iris = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(wellX, wellY));
  iris.addColorStop(0, '#36271d'); iris.addColorStop(.4, '#0e1b22'); iris.addColorStop(1, '#030b10');
  ctx.beginPath(); ctx.ellipse(cx, cy, wellX, wellY, 0, 0, turn);
  ctx.fillStyle = iris; ctx.fill(); stroke('#020810', 10); stroke(sheen, 3);
  ring(ctx, cx, cy, wellX * .94, wellY * .94, '#465768', 1);
  for (const s of sectors) {
    if (!s.group.kind) continue;
    band(ctx, polar, s.angle - .11, s.arc * .81, .319, .33, 0);
    ctx.fillStyle = s.color + 'a5'; ctx.fill();
  }
  const oy = cy - size * .044;
  optic(frame, { x: cx, y: oy, r, lift: r * .27, depth: 0 }, true, true, selected === pin ? 1 : 0, tilt);
  hit('lens:' + pin.id, displayName(pin), cx - r, oy - r, r * 2, r * 2);
  if (cx > 0 && cx < width && oy + r + 28 < height)
    legend(ctx, width, cx, oy + r + 17, displayName(pin), '#ffe5b2', rx * .5);
  // The strips describe the whole bank, even when a folder spans several
  // adjacent plates. Place them in the channels between the ring and lenses.
  const placed: {x: number; y: number; w: number}[] = [];
  const groups = new Map<DenseGraph['sectors'][number]['group'], { angle: number; color: string }>();
  for (const s of sectors) {
    const known = groups.get(s.group);
    if (known) known.angle += s.arc / 2;
    else groups.set(s.group, { angle: s.angle, color: s.color });
  }
  const ranked = [...groups].sort(([a], [b]) => b.rows.length - a.rows.length);
  for (const [group, { angle, color }] of ranked) {
    if (attentive || !group.kind || size < 220 || placed.length >= 5 || group.rows.length < 8) continue;
    const text = group.title + ' · ' + group.rows.length;
    ctx.font = '600 13px system-ui';
    const w = ctx.measureText(text).width + 16;
    for (const distance of [.42, .46, .49]) {
      const { x, y } = polar(angle, distance);
      if (x - w / 2 < 0 || x + w / 2 > width || y < 14 || y > height - 14 ||
        Math.hypot(Math.max(0, Math.abs(x - cx) - w / 2) / rx, Math.max(0, Math.abs(y - cy) - 13) / ry) < .33 ||
        placed.some(p => Math.abs(x - p.x) < (p.w + w) / 2 + 10 && Math.abs(y - p.y) < 29) ||
        [...positions.values()].some(p => Math.abs(x - p.x) < w / 2 + bead && Math.abs(y - p.y) < 13 + bead)) continue;
      placed.push({ x, y, w });
      legend(ctx, width, x, y, text, color, w);
      break;
    }
  }
  if (hover && focusBank) {
    const { group, color } = focusBank;
    legend(ctx, width, width / 2, 18, group.title + ' · ' + group.kind + ' · ' + group.rows.length, color, width - 20);
  }
  for (const { text, x, y } of labels) {
    if (x < 0 || x > width || y < 0 || y > height) continue;
    const limit = Math.min(222, width * .46);
    ctx.font = '600 13px system-ui';
    const w = Math.min(limit, ctx.measureText(text).width + 16);
    const tx = Math.max(w / 2 + 4, Math.min(width - w / 2 - 4, x));
    for (const offset of [-1, 1, -2, 2]) {
      const ty = y + offset * (bead + 25);
      if (ty < (hover ? 47 : 16) || ty > height - 46 ||
        placed.some(p => Math.abs(tx - p.x) < (w + p.w) / 2 + 5 && Math.abs(ty - p.y) < 27)) continue;
      ctx.beginPath(); ctx.moveTo(x, y + Math.sign(offset) * bead); ctx.lineTo(tx, ty);
      stroke('#030a10', 3); stroke('#ffe3aa', 1);
      legend(ctx, width, tx, ty, text, '#ffe5b2', limit);
      placed.push({ x: tx, y: ty, w });
      break;
    }
  }
  if (readout && selected !== pin) {
    const trace = !attentive && junction;
    const label = trace ? readout + '   ›' : readout;
    legend(ctx, width, width / 2, height - 18, label, '#ffe5b2', width - 30);
    if (trace) {
      const span = Math.min(width, ctx.measureText(label).width + 24);
      hit('trace:' + trace.node.id, 'Follow ' + readout, (width - span) / 2, height - 35, span, 35);
    }
  }
}
