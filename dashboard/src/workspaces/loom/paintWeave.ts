import type { SceneFrame } from '../../viz/scene/Stage';
import { xToTime } from '../../viz/temporal/layout.ts';
import type { JourneyRelation, ScenePoint, SceneWindow, TemporalSceneModel } from '../../viz/temporal/types.ts';
import { loomBed } from './loomBed.ts';
import { axisTicks } from './tracks.ts';
import { forkCurve, type Thread } from './weave.ts';

type Context = CanvasRenderingContext2D;
const colours = ['#83d9ff', '#3ee4ca', '#bd9bff', '#ffba65', '#7a95ac'];

/**
 * The Loom letters in T3's typeface, sizes and weights. Its stylesheet gives them to the canvas as tokens,
 * and a drawing without a document falls back to the same sizes in the browser's own face.
 */
function lettering(ctx: Context) {
  const style = ctx.canvas && typeof getComputedStyle === 'function' ? getComputedStyle(ctx.canvas) : undefined;
  const token = (name: string, plain: string) => style?.getPropertyValue(name).trim() || plain;
  const face = (weight: 400 | 600, size: 11 | 12) =>
    [token('--td-weight-' + weight, String(weight)), token('--td-text-' + size, size / 16 + 'rem'), token('--td-font', 'sans-serif')].join(' ');
  return { note: face(400, 12), label: face(600, 12), tick: face(400, 11) };
}

function polyline(ctx: Context, points: ScenePoint[]) {
  ctx.beginPath();
  for (const p of points) ctx.lineTo(p.x, p.y);
}

/** Map the Cycles strips by distance along the path. A small overlap hides
 * sampling seams on the outside of each bend. */
function cable(ctx: Context, atlas: HTMLImageElement | null, points: ScenePoint[], row: number, size: number, width: number) {
  if (points.length < 2) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  polyline(ctx, points);
  ctx.lineWidth = size * .79;
  ctx.strokeStyle = '#01060b';
  if (size > 3) {
    ctx.shadowColor = '#000e';
    ctx.shadowBlur = size * .8;
    ctx.shadowOffsetY = size * .6;
  }
  ctx.stroke();
  ctx.shadowColor = 'transparent';
  ctx.strokeStyle = colours[row]!;
  ctx.lineWidth = size * .58;
  ctx.stroke();
  if (atlas && size >= 3) {
    let distance = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!;
      const dx = b.x - a.x, dy = b.y - a.y;
      const length = Math.hypot(dx, dy);
      if (!length) continue;
      ctx.save();
      ctx.translate(a.x, a.y);
      ctx.rotate(Math.atan2(dy, dx));
      // A link can span days at minute zoom. Slice only the part inside
      // the camera, keeping the twist phase anchored to the true endpoint.
      const tile = size * 8;
      const edge = width + size;
      const t0 = (-size - a.x) / dx, t1 = (edge - a.x) / dx;
      let offset = dx ? Math.max(0, Math.min(t0, t1)) * length : 0;
      const finish = dx ? Math.min(1, Math.max(t0, t1)) * length : length;
      while (finish - offset > 1e-6) {
        let u = (distance + offset) % tile;
        if (tile - u < 1e-6) u = 0;
        const n = Math.min(finish - offset, tile - u);
        ctx.drawImage(atlas, 512 * u / tile, row * 64, 512 * n / tile, 64,
          offset - .35, -size / 2, n + .7, size);
        offset += n;
      }
      distance += length;
      ctx.restore();
    }
  }
  ctx.restore();
}

function ferrule(ctx: Context, atlas: HTMLImageElement | null, x: number, y: number, size: number, angle: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  if (atlas) {
    ctx.drawImage(atlas, 224, 320, 64, 64, -.5 * size, -.5 * size, size, size);
  } else {
    ctx.fillStyle = '#d69d58';
    ctx.fillRect(-size * .25, -size * .5, size * .5, size);
  }
  ctx.restore();
}

interface WeavePaint {
  model: TemporalSceneModel;
  threads: Thread[];
  relations: readonly JourneyRelation[];
  positions: ReadonlyMap<string, number>;
  view: SceneWindow;
  atlas: HTMLImageElement | null;
  selected: string | null;
  stop: string | null;
  time: number | null;
  reduced: boolean;
}

export function paintWeave(frame: SceneFrame, options: WeavePaint) {
  const { ctx, width, height, hover, sprite, hit } = frame;
  const { model, threads, view, atlas, selected, time, stop } = options;
  const type = lettering(ctx);
  const smooth = (key: string, target: number, ms = 320) =>
    options.reduced ? target : frame.ease(key, target, ms);
  const left = Math.min(32, width * .06), right = width - left;
  const bottom = height - 44;
  const orderOnly = model.nodes.some(node => node.xBasis === 'sequence');
  const room = Math.max(1, bottom - 48 - (orderOnly ? 32 : 0));
  const camera = { start: smooth('start', view.start), end: smooth('end', view.end) };
  const scale = (right - left) / (camera.end - camera.start);
  const x = (stamp: number) => left + scale * (stamp - camera.start);
  const toX = (pixel: number) => x(xToTime(model.viewport, pixel));
  const full = model.viewport.window;
  const byId = new Map(options.relations.map(link => [link.id, link]));
  const fibers = new Map(model.spindle?.fibers.map(fiber => [fiber.id, fiber]));
  const active = model.nodes.find(node => node.id === stop);
  const pointed = model.nodes.find(node => node.id === hover);
  const focus = selected ?? active?.laneId ?? (stop ? byId.get(stop)?.toLaneId : null);
  const hoveredLink = hover ? byId.get(hover) : null;
  const crowded = threads.length > 12;
  const small = width < 600;
  const hand = time != null ? x(time) : null;
  const backdrop = new Set<string>();
  const subject = selected ? threads.find(t => t.lane.id === selected) : undefined;
  const parents = new Set(threads.map(t => t.fork?.fromLaneId));
  const strands = threads.map(thread => {
    const { lane, rank, home } = thread;
    const fiber = fibers.get(lane.id);
    const folded = fiber != null && fiber.ownerLaneId !== lane.id;
    const direct = lane.id === focus;
    const related = fiber?.focus === 'path' || thread.fork?.fromLaneId === focus && focus != null;
    const raised = lane.id === hover || 'label:' + lane.id === hover || lane.id === pointed?.laneId
      || lane.id === hoveredLink?.toLaneId;
    const depth = smooth('depth:' + lane.id, direct ? 1 : raised ? .82 : related ? .58 : 0, 210);
    const near = rank < 3 && !folded;
    const diameter = Math.min(small ? 13 : crowded ? 18 : 22, Math.max(9, room * .055));
    // The outer threads share the remaining pitch. Keep their outlines
    // distinct even when a small panel holds the entire loaded page.
    const pitch = room * .94 / (threads.length + 6);
    const baseSize = near ? diameter * (1 - rank * .13) : folded ? 2.6
      : Math.max(2.4, Math.min(crowded ? 5 : 7.5, pitch * .8));
    const size = baseSize + depth * diameter * (near ? .3 : .68);
    const labelGap = Math.max(22, size * .5 + 17);
    const row = direct ? 1 : near || related || raised ? rank % 3 : 4;
    const alpha = Math.min(1, (focus ? .32 : near ? 1 : folded ? .63 : .86) + depth);
    const start = x(lane.start);
    const end = lane.end == null ? start + 16 : x(lane.end);
    const bendScale = lane.end == null ? 0 : Math.min(1, (end - start) / Math.max(1, room * .7));
    // Open a gap on both sides of a selection without dragging it across
    // adjacent threads. Keep their relative order through the whole move.
    const spread = subject ? (home - subject.home) * .6 : 0;
    const level = smooth('level:' + lane.id, subject ? .7 * home + .15 + Math.max(-.13, Math.min(.13, spread * 5)) : home);
    const y = (px: number) => {
      const u = Math.min(1, Math.max(0, (px - start) / Math.max(1, end - start)));
      const progress = (camera.start - full.start + (px - left) / scale) / (full.end - full.start);
      const tide = Math.sin(6.8 * progress + .4 + home * 3) * .038;
      const wave = Math.sin(7 * u + rank * 2.7) * (crowded ? .009 : .027);
      return 20 + room * (level + tide + bendScale * wave);
    };
    const first = Math.max(left, start);
    const limit = fiber?.points.at(-1);
    const last = Math.min(right, end, limit && lane.end != null ? toX(limit.x) : Infinity,
      model.cursor?.xBasis === 'time' ? toX(model.cursor.x) : Infinity);
    return { thread, fiber, first, last, start, end, y, row, size, alpha, depth, near, raised, labelGap };
  });
  const locations = new Map(strands.map(s => [s.thread.lane.id, s]));

  const forks = new Map<string, { origin: number; join: number }>();
  const admitted = new Set(model.paths.filter(path => path.kind === 'spawn').map(path => path.id));
  for (const s of [...strands].sort((a, b) => a.start - b.start || a.thread.lane.depth - b.thread.lane.depth)) {
    const link = s.thread.fork;
    if (link?.time == null || !admitted.has(link.id) || !s.fiber || s.thread.lane.end == null
      || s.end <= s.start || (link.grade !== 'exact' && link.grade !== 'explicit')) continue;
    const parent = locations.get(link.fromLaneId);
    const origin = x(link.time);
    if (!parent?.fiber || parent === s || origin > s.start || origin < parent.start || origin > parent.end) continue;
    const reach = Math.min((s.end - s.start) * .58, Math.max(64, width * .15));
    const join = s.start + reach;
    s.y = forkCurve(parent.y, s.y, origin, join);
    forks.set(link.id, { origin, join });
  }
  const angle = (s: typeof strands[number], px: number) => Math.atan2(s.y(px + 1) - s.y(px - 1), 2);
  loomBed(frame, left, bottom, hand);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, bottom);
  ctx.clip();
  const obstacles: { x: number; y: number; width: number; radius: number }[] = [];
  const reserve = (x: number, y: number, radius: number) =>
    obstacles.push({ x: x - radius, y, width: radius * 2, radius });
  const visible = strands.filter(s => s.fiber && s.first <= s.last);
  visible.sort((a, b) => a.depth - b.depth || b.thread.rank - a.thread.rank);
  const laneTargets: Array<() => void> = [];
  for (const s of visible) {
    const { thread: { lane }, first, last, y, size, row } = s;
    ctx.save();
    ctx.globalAlpha = s.alpha;
    const fork = s.thread.fork && forks.get(s.thread.fork.id);
    const steps = Math.max(fork && fork.join > first ? 24 : 1, Math.ceil((last - first) / (small ? 3 : 5)));
    const points = Array.from({ length: steps + 1 }, (_, i) => {
      const px = first + i / steps * (last - first);
      return { x: px, y: y(px) };
    });
    // A cropped cable passes through the roller. A recorded endpoint
    // inside the window stays exactly where the observation was made.
    for (const edge of [left, right]) {
      if (edge === left ? s.start >= left : s.end <= right || last < right) continue;
      const mount = Math.min(size, left * .6);
      const center = edge + (edge === left ? -1 : 1) * left * .24;
      ctx.fillStyle = '#627d8d';
      ctx.fillRect(Math.min(edge, center), y(edge) - mount * .3, left * .24, mount * .6);
      ferrule(ctx, atlas, center, y(edge), mount, 0);
    }
    if (lane.end == null) ctx.setLineDash([2, 4]);
    cable(ctx, lane.end == null ? null : atlas, points, row, size, width);
    if (Math.abs(last - s.end) < .01 && lane.endSource === 'last_message') {
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = colours[row]!;
      ctx.setLineDash([3, 3]);
      polyline(ctx, [{ x: last, y: y(last) }, { x: last + 13, y: y(last) }]);
      ctx.stroke();
    }
    ctx.restore();
    const mid = (first + last) / 2;
    const baseRadius = Math.min(size * .4, 8);
    laneTargets[s.thread.rank] = () =>
      hit(lane.id, lane.provider + ' · ' + lane.label, mid - 12, y(mid) - 12, 24, 24,
        { points, radius: Math.max(5, baseRadius) });
  }

  // Hover changes paint order. Keyboard traversal keeps the recorded ranks.
  laneTargets.forEach(register => register());

  // Crossing in screen space never creates a junction. Only admitted directed
  // links get a fitted cord, with a broken leader for uncertain placement.
  for (const path of model.paths) {
    if (path.kind !== 'spawn' && path.kind !== 'handoff' && path.kind !== 'rejoin' && path.kind !== 'result') continue;
    const from = locations.get(path.fromId), to = locations.get(path.toId);
    if (!from || !to || path.grade === 'ambiguous') continue;
    const link = byId.get(path.id);
    if (link?.time == null) continue;
    const px = x(link.time);
    if (!to.fiber || !from.fiber) continue;
    const fork = forks.get(path.id);
    const lit = path.id === hover || path.id === stop || to.raised || to.thread.lane.id === focus;
    let points: ScenePoint[];
    if (fork) {
      // Gold is the leading part of the outgoing silk. Never extend it
      // beyond the read head, or paint the rest of a hidden session.
      const start = Math.max(left, fork.origin);
      const finish = Math.min(to.last, to.start + (fork.join - to.start) * .78);
      if (finish < start) continue;
      points = Array.from({ length: 33 }, (_, i) => {
        const x = start + (finish - start) * i / 32;
        return { x, y: to.y(x) };
      });
    } else {
      const tx = path.kind === 'spawn' ? to.start : px;
      if (Math.max(px, tx) < left || Math.min(px, tx) > right) continue;
      points = [{ x: px, y: from.y(px) }, { x: tx, y: to.y(tx) }];
    }
    const mid = fork ? points[20]! : {
      x: (points[0]!.x + points[1]!.x) / 2,
      y: (points[0]!.y + points[1]!.y) / 2,
    };
    ctx.save();
    ctx.globalAlpha = lit ? 1 : focus ? .35 : fork ? .9 : .72;
    if (path.grade !== 'exact' && path.grade !== 'explicit') {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#efbc78';
      ctx.lineWidth = lit ? 3 : 1.4;
      polyline(ctx, points);
      ctx.stroke();
    } else {
      const gauge = lit ? 6 : to.near ? 5 : crowded || small ? 2.6 : 3.8;
      cable(ctx, atlas, points, 3, gauge, width);
      if (px >= left && px <= right && (lit || from.near)) {
        ferrule(ctx, atlas, px, from.y(px), Math.max(gauge * 1.6, from.size), angle(from, px));
      }
    }
    ctx.restore();
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!, b = points[i]!;
      obstacles.push({ x: Math.min(a.x, b.x) - 4, y: (a.y + b.y) / 2,
        width: Math.abs(a.x - b.x) + 8, radius: Math.abs(a.y - b.y) / 2 + 4 });
    }
    if (path.id === hover || path.id === stop) {
      reserve(mid.x, mid.y, 11);
      sprite('stud', mid.x, mid.y, 22);
      ctx.fillStyle = '#fff0b8';
      ctx.beginPath();
      ctx.arc(mid.x, mid.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    hit(path.id, path.grade + ' ' + path.kind + ' · ' + path.basis, mid.x - 9, mid.y - 9, 18, 18, { points, radius: 5 });
  }

  // Undated turns have their own ordinal rail. They cannot move the clock.
  if (orderOnly) {
    ctx.fillStyle = '#08151f';
    ctx.fillRect(left, bottom - 34, right - left, 27);
    ctx.font = type.note;
    ctx.fillStyle = '#b6d3dd';
    ctx.fillText('Turn order', left, bottom - 13);
  }
  const nodes = [...model.nodes].sort((a, b) => Number(a.id === stop) - Number(b.id === stop));
  for (const node of nodes) {
    const s = locations.get(node.laneId);
    const ordinal = node.xBasis === 'sequence' ? options.positions.get(node.ref) : null;
    if (ordinal === undefined) continue;
    const px = ordinal == null ? toX(node.x) : left + 76 + (right - left - 76) * ordinal;
    if (!s || px < left || px > right) continue;
    const py = ordinal == null ? s.y(px) : bottom - 17;
    const important = node.id === stop || node.id === hover;
    const bin = Math.round(px / 8) + ':' + Math.round(py / 8);
    if (backdrop.has(bin) && !important) continue;
    backdrop.add(bin);
    const start = node.kind === 'session_start';
    const cap = node.kind === 'session_end';
    const size = important ? 24 : !node.glyphVisible || s.alpha < .5 ? 5 : crowded ? 8 : 11;
    ctx.save();
    ctx.globalAlpha = important ? 1 : Math.max(.55, s.alpha);
    const junction = s.thread.fork && forks.has(s.thread.fork.id);
    // T3's last dated observation can be a tool or file edit. Use its
    // existing bead as the anchor without inventing a session-end event.
    const atStart = !junction && Math.abs(px - s.start) < .01;
    const atEnd = s.thread.lane.end != null && s.thread.lane.endSource !== 'last_message'
      && Math.abs(px - s.end) < .01;
    const mounted = ordinal == null && node.grade === 'exact' && (atStart || atEnd)
      && !important && (s.near || s.raised);
    const fitting = Math.max(size, s.size * 1.12);
    if (mounted) {
      sprite('socket', px, py, fitting * 1.55);
      sprite('disc', px, py, fitting * 1.16);
    }
    if ((cap || (start && !junction)) && node.grade === 'exact' && s.size >= 4) {
      ferrule(ctx, atlas, px, py, fitting, angle(s, px));
    }
    reserve(px, py, important ? 18 : mounted ? fitting * .78 : cap || start ? fitting / 2 : size * .4);
    ctx.fillStyle = important ? '#fff5d6' : start || cap ? '#b3d8e8' : '#ffd597';
    ctx.strokeStyle = '#38251a';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(px, py, size * .31, 0, Math.PI * 2);
    if (node.grade === 'exact' || node.grade === 'explicit') ctx.fill();
    else ctx.strokeStyle = '#ffcb84';
    ctx.stroke();
    if (important) {
      sprite('socket', px, py, 36);
      ctx.fillStyle = '#ffda90';
      ctx.shadowBlur = 16;
      ctx.shadowColor = '#ffaa48';
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    const r = Math.max(7, size * .68);
    hit(node.id, node.grade + ' · ' + node.label + ' · ' + s.thread.lane.label, px - r, py - r, r * 2, r * 2);
  }

  ctx.font = type.label;
  ctx.textBaseline = 'middle';
  const priority = (s: typeof strands[number]) =>
    s.raised ? 4 : s.thread.lane.id === focus ? 3 : s.near ? 2 : parents.has(s.thread.lane.id) ? 1 : 0;
  let labelCount = 0;
  for (const s of visible.reverse().sort((a, b) => priority(b) - priority(a))) {
    if (labelCount >= Math.min(small ? 3 : 7, Math.max(2, Math.floor(room / 54)))) break;
    if (!s.near && !s.depth && s.last - s.first < (small ? 80 : 110)) continue;
    const { lane } = s.thread;
    const fork = s.thread.fork && forks.get(s.thread.fork.id);
    const base = Math.min(s.last, Math.max(s.first, fork?.join ?? s.first));
    const name = lane.agent || lane.label;
    const limit = Math.min(s.raised ? 360 : 200, width * (s.raised ? .86 : .43));
    let label = name.slice(0, 38);
    while (label.length > 2 && ctx.measureText(label + '…').width > limit) label = label.slice(0, -1);
    if (label !== name) label += '…';
    const w = ctx.measureText(label).width + 14;
    if (w > right - left) continue;
    // Keep type off the opening fan and prefer a clear patch of the bed.
    let anchor: { lx: number; ly: number; mid: number } | undefined;
    const fractions = parents.has(lane.id) ? [.19, .78, .35] : [.6, .9, .3];
    const openTip = lane.end != null && lane.endSource !== 'last_message' && s.end === s.last && s.end + w + 24 < right;
    if (openTip && s.last - base < w * 2) fractions.unshift(1);
    for (const fraction of fractions) {
      const mid = base + (s.last - base) * fraction;
      const tip = fraction === 1;
      const lx = tip ? mid + 24 : Math.max(left, Math.min(right - w, mid - w / 2));
      const gap = s.labelGap;
      const offsets = tip ? [0] : s.near ? [-gap, gap, -gap - 12, gap + 12] : [-gap, gap];
      const ly = offsets.map(offset => s.y(mid) + offset).find(y =>
        y > 29 && y < bottom - (orderOnly ? 48 : 22)
        && !obstacles.some(b => Math.abs(y - b.y) < 13 + b.radius && lx < b.x + b.width + 4 && lx + w > b.x - 4)
        && !visible.some(other => {
          if (other.last < lx || other.first > lx + w) return false;
          const a = Math.max(lx, other.first), b = Math.min(lx + w, other.last);
          const clearance = 12 + other.size * .45;
          const startY = other.y(a), midY = other.y((a + b) / 2), endY = other.y(b);
          return y > Math.min(startY, midY, endY) - clearance && y < Math.max(startY, midY, endY) + clearance;
        }));
      if (ly !== undefined) { anchor = { lx, ly, mid }; break; }
    }
    if (!anchor) continue;
    const { lx, ly, mid } = anchor;
    labelCount++;
    obstacles.push({ x: lx, y: ly, width: w, radius: 10 });
    const strandY = s.y(mid);
    ctx.strokeStyle = colours[s.row]! + 'aa';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ly === strandY) {
      ctx.moveTo(mid + s.size * .35, ly);
      ctx.lineTo(lx, ly);
    } else {
      ctx.moveTo(mid, strandY + Math.sign(ly - strandY) * s.size * .35);
      ctx.lineTo(Math.max(lx + 5, Math.min(lx + w - 5, mid)), ly);
    }
    ctx.stroke();
    ctx.beginPath();
    ctx.roundRect(lx, ly - 10, w, 20, 4);
    ctx.fillStyle = '#081923';
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = s.depth ? '#96ffeb' : '#e4f3fb';
    ctx.fillText(label, lx + 7, ly);
    hit('label:' + lane.id, lane.label, lx, ly - 10, w, 20);
  }
  if (!visible.length && !backdrop.size) {
    ctx.fillStyle = '#c5d7df';
    ctx.textAlign = 'center';
    ctx.fillText('No revealed sessions in this window', width / 2, height / 2, width - 24);
  }
  ctx.restore();

  ctx.font = type.tick;
  ctx.textAlign = 'center';
  ctx.fillStyle = '#c3dce5';
  ctx.textBaseline = 'middle';
  let labelEnd = left;
  for (const tick of axisTicks(camera, right - left)) {
    const px = tick.x + left;
    ctx.fillRect(px, bottom + 6, 1, 6);
    const half = ctx.measureText(tick.label).width / 2;
    if (px - half >= labelEnd && px + half <= right) {
      ctx.fillText(tick.label, px, bottom + 21);
      labelEnd = px + half + 6;
    }
  }
  // The lower rail always spans the whole loaded page. Keep the position of
  // an off-camera read head visible, even at a very narrow time scale.
  const rail = (time: number) => left + (right - left) * (time - full.start) / (full.end - full.start);
  const base = height - 6;
  ctx.fillStyle = '#15313d';
  ctx.fillRect(left, base - 1, right - left, 2);
  ctx.fillStyle = '#7bc5cf77';
  for (const fiber of fibers.values()) {
    const a = rail(xToTime(model.viewport, fiber.points[0]!.x));
    const b = rail(xToTime(model.viewport, fiber.points.at(-1)!.x));
    // The plugin reports measured spans without claiming a session end.
    const lane = locations.get(fiber.id)?.thread.lane;
    ctx.fillRect(a, base - 2, lane?.end != null ? Math.max(1, b - a) : 1, 4);
  }
  ctx.strokeStyle = '#bce4e8aa';
  ctx.lineWidth = 1;
  const l = Math.max(left, rail(camera.start));
  ctx.strokeRect(l, base - 4, Math.max(2, Math.min(right, rail(camera.end)) - l), 8);
  if (time != null) {
    ctx.fillStyle = '#ffce81';
    ctx.fillRect(rail(time) - 1, base - 5, 2, 10);
  }
}
