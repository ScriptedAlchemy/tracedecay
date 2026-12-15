import type { SceneFrame } from '../../viz/scene/Stage';
import { xToTime } from '../../viz/temporal/layout.ts';
import type { JourneyRelation, ScenePoint, SceneWindow, TemporalSceneModel } from '../../viz/temporal/types.ts';
import { axisTicks } from './tracks.ts';
import type { Thread } from './weave.ts';

type Context = CanvasRenderingContext2D;
const colours = ['#83d9ff', '#3ee4ca', '#bd9bff', '#ffba65', '#7a95ac'];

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

function bed({ ctx, width, height, light }: SceneFrame) {
  const field = ctx.createRadialGradient(width * .45, height * .43, 0, width * .45, height * .43, Math.max(width * .6, height * .72));
  field.addColorStop(0, light ? '#244555' : '#1b3646');
  field.addColorStop(.55, '#101e29');
  field.addColorStop(1, '#050b10');
  ctx.fillStyle = field;
  ctx.fillRect(0, 0, width, height);
  const rim = ctx.createLinearGradient(0, 0, 0, height);
  rim.addColorStop(0, '#aacde700');
  rim.addColorStop(.34, '#8cb0d126');
  rim.addColorStop(.78, '#edac5f1c');
  rim.addColorStop(1, '#edac5f00');
  for (let x = -6; x < width; x += 6) {
    ctx.fillStyle = '#02070d44';
    ctx.fillRect(x, 0, 2, height);
    ctx.fillStyle = rim;
    ctx.fillRect(x + 2, 0, .8, height);
  }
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
  const byId = new Map(options.relations.map(link => [link.id, link]));
  const fibers = new Map(model.spindle?.fibers.map(fiber => [fiber.id, fiber]));
  const active = model.nodes.find(node => node.id === stop);
  const pointed = model.nodes.find(node => node.id === hover);
  const focus = selected ?? active?.laneId;
  const hand = time != null ? x(time) : null;
  const backdrop = new Set<string>();
  const strands = threads.map(thread => {
    const { lane, rank, home } = thread;
    const fiber = fibers.get(lane.id);
    const folded = fiber != null && fiber.ownerLaneId !== lane.id;
    const direct = lane.id === focus;
    const related = fiber?.focus === 'path' || thread.fork?.fromLaneId === focus && focus != null;
    const raised = lane.id === hover || 'label:' + lane.id === hover || lane.id === pointed?.laneId;
    const depth = smooth('depth:' + lane.id, direct ? 1 : raised ? .82 : related ? .58 : 0, 210);
    const near = rank < 3 && !folded;
    const diameter = Math.min(24, Math.max(9, room * .055));
    const baseSize = near ? diameter * (1 - rank * .13) : folded ? 1.6 : rank < 12 ? 5 : 2.4;
    const size = baseSize + depth * diameter * (near ? .62 : 1.3);
    const labelGap = Math.max(18, baseSize * .5 + 14) + (direct ? 7 : 0);
    const row = direct ? 1 : near || related || raised ? rank % 3 : 4;
    const alpha = Math.min(1, (folded ? .21 : focus ? .31 : near ? 1 : .63) + depth);
    const start = x(lane.start);
    const end = lane.end == null ? start + 16 : x(lane.end);
    const bendScale = lane.end == null ? 0 : Math.min(1, (end - start) / Math.max(1, room * .7));
    const lift = smooth('lift:' + lane.id, lane.id === selected ? .42 : 0);
    const y = (px: number) => {
      const u = Math.min(1, Math.max(0, (px - start) / Math.max(1, end - start)));
      const bend = Math.sin(u * Math.PI);
      const wave = Math.sin(6.8 * u + rank * 2.7) * .067 + Math.sin(14 * u + rank) * .019;
      const drift = (rank === 0 ? -.09 : rank % 2 ? .065 : -.065) * bend;
      return 20 + room * (home * (1 - lift) + lift / 2 + bendScale * (drift + wave * (near ? 1 : .6)));
    };
    const angle = (px: number) => Math.atan2(y(px + 1) - y(px - 1), 2);
    const first = Math.max(left, start);
    const limit = fiber?.points.at(-1);
    const last = Math.min(right, end, limit && lane.end != null ? toX(limit.x) : Infinity,
      model.cursor?.xBasis === 'time' ? toX(model.cursor.x) : Infinity);
    return { thread, fiber, first, last, start, end, y, angle, row, size, alpha, depth, near, labelGap };
  });
  const locations = new Map(strands.map(s => [s.thread.lane.id, s]));

  bed(frame);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, width, bottom);
  ctx.clip();
  const labels: { x: number; y: number; width: number }[] = [];
  const visible = strands.filter(s => s.fiber && s.first <= s.last);
  visible.sort((a, b) => a.depth - b.depth || b.thread.rank - a.thread.rank);
  for (const s of visible) {
    const { thread: { lane }, first, last, y, size, row } = s;
    ctx.save();
    ctx.globalAlpha = s.alpha;
    const steps = Math.max(1, Math.ceil((last - first) / (size > 3 ? 6 : 16)));
    const points = Array.from({ length: steps + 1 }, (_, i) => {
      const px = first + i / steps * (last - first);
      return { x: px, y: y(px) };
    });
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
    const half = Math.min(65, Math.max(12, (last - first) / 2));
    hit(lane.id, lane.provider + ' · ' + lane.label, mid - half, y(mid) - 12, half * 2, 24);
  }

  // Crossing in screen space never creates a junction. Only admitted directed
  // links get a fitted cord, with a broken leader for uncertain placement.
  for (const path of model.paths) {
    if (path.kind !== 'spawn' && path.kind !== 'handoff' && path.kind !== 'rejoin' && path.kind !== 'result') continue;
    const from = locations.get(path.fromId), to = locations.get(path.toId);
    if (!from || !to || path.grade === 'ambiguous') continue;
    const link = byId.get(path.id);
    if (link?.time == null) continue;
    const px = x(link.time);
    const tx = path.kind === 'spawn' ? to.start : px;
    if (Math.max(px, tx) < left || Math.min(px, tx) > right || !to.fiber || !from.fiber) continue;
    const py = from.y(px), ty = to.y(tx);
    const bow = Math.min(32, Math.abs(py - ty) * .26) * (px > width * .75 ? -1 : 1);
    const points = Array.from({ length: 31 }, (_, i) => {
      const t = i / 30;
      return { x: px + (tx - px) * t + Math.sin(Math.PI * t) * bow, y: py + (ty - py) * t * t * (3 - 2 * t) };
    });
    ctx.save();
    if (path.grade === 'inferred') {
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = '#efbc78';
      ctx.lineWidth = 1.8;
      polyline(ctx, points);
      ctx.stroke();
    } else {
      cable(ctx, atlas, points, 3, Math.max(5, from.size * .45), width);
      ferrule(ctx, atlas, px, py, Math.max(9, from.size * 1.18), from.angle(px));
      ferrule(ctx, atlas, tx, ty, Math.max(9, to.size * 1.18), to.angle(tx));
    }
    ctx.restore();
    const mid = points[15]!;
    if (path.id === hover || path.id === stop) {
      sprite('stud', mid.x, mid.y, 22);
      ctx.fillStyle = '#fff0b8';
      ctx.beginPath();
      ctx.arc(mid.x, mid.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    hit(path.id, path.grade + ' ' + path.kind + ' · ' + path.basis, mid.x - 13, mid.y - 13, 26, 26);
  }

  // Undated turns have their own ordinal rail. They cannot move the clock.
  if (orderOnly) {
    ctx.fillStyle = '#08151f';
    ctx.fillRect(0, bottom - 34, width, 34);
    ctx.font = '12px "IBM Plex Sans", sans-serif';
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
    const size = important ? 24 : !node.glyphVisible || s.alpha < .5 ? 5 : 11;
    ctx.save();
    ctx.globalAlpha = important ? 1 : Math.max(.55, s.alpha);
    if ((start || cap) && node.grade === 'exact' && s.size >= 4) {
      ferrule(ctx, atlas, px, py, Math.max(size, s.size * 1.12), s.angle(px));
    }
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

  ctx.font = '600 13px "IBM Plex Sans", sans-serif';
  ctx.textBaseline = 'middle';
  for (const s of visible.reverse()) {
    if (labels.length >= Math.min(8, Math.max(2, Math.floor(room / 46)))) break;
    if (!s.near && !s.depth && s.last - s.first < 35) continue;
    const { lane } = s.thread;
    const mid = s.first + (s.last - s.first) * .48;
    const name = lane.agent || lane.label;
    const limit = Math.min(200, width * .43);
    let label = name.slice(0, 38);
    while (label.length > 2 && ctx.measureText(label + '…').width > limit) label = label.slice(0, -1);
    if (label !== name) label += '…';
    const w = ctx.measureText(label).width;
    const lx = Math.max(8, Math.min(width - w - 8, mid - w / 2));
    const gap = s.labelGap;
    const ly = [-gap, gap].map(offset => s.y(mid) + offset).find(y =>
      y > 10 && y < bottom - (orderOnly ? 46 : 12) && !labels.some(b => Math.abs(y - b.y) < 22 && lx < b.x + b.width + 8 && lx + w > b.x - 8));
    if (ly == null) continue;
    labels.push({ x: lx, y: ly, width: w });
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#051016ed';
    ctx.lineWidth = 4;
    ctx.strokeText(label, lx, ly);
    ctx.fillStyle = s.depth ? '#96ffeb' : '#e4f3fb';
    ctx.fillText(label, lx, ly);
    hit('label:' + lane.id, lane.label, lx, ly - 10, w, 20);
  }
  if (!visible.length && !backdrop.size) {
    ctx.fillStyle = '#c5d7df';
    ctx.textAlign = 'center';
    ctx.fillText('No revealed sessions in this window', width / 2, height / 2, width - 24);
  }
  ctx.restore();

  ctx.fillStyle = '#456171';
  ctx.fillRect(left, bottom, right - left, 1);
  ctx.font = '11px "IBM Plex Mono", monospace';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#adc5cf';
  for (const tick of axisTicks(camera, right - left)) {
    const px = tick.x + left;
    ctx.fillRect(px, bottom, 1, 6);
    const half = ctx.measureText(tick.label).width / 2;
    if (px > half && px < width - half) ctx.fillText(tick.label, px, bottom + 21);
  }
  // The lower rail always spans the whole loaded page. Keep the position of
  // an off-camera read head visible, even at a very narrow time scale.
  const full = model.viewport.window;
  const rail = (time: number) => left + (right - left) * (time - full.start) / (full.end - full.start);
  const base = height - 6;
  ctx.fillStyle = '#15313d';
  ctx.fillRect(left, base - 1, right - left, 2);
  ctx.fillStyle = '#7bc5cf77';
  for (const fiber of fibers.values()) {
    const a = rail(xToTime(model.viewport, fiber.points[0]!.x));
    const b = rail(xToTime(model.viewport, fiber.points.at(-1)!.x));
    ctx.fillRect(a, base - 2, fiber.endSource ? Math.max(1, b - a) : 1, 4);
  }
  ctx.strokeStyle = '#bce4e8aa';
  ctx.lineWidth = 1;
  const l = Math.max(left, rail(camera.start));
  ctx.strokeRect(l, base - 4, Math.max(2, Math.min(right, rail(camera.end)) - l), 8);
  if (time != null) {
    ctx.fillStyle = '#ffce81';
    ctx.fillRect(rail(time) - 1, base - 5, 2, 10);
  }
  if (hand != null && hand >= left && hand <= right) {
    const px = smooth('playhead', hand, 170);
    ctx.fillStyle = '#ffcb79aa';
    ctx.fillRect(px, 0, 1, bottom);
    sprite('stud', px, bottom, 23);
    ctx.fillStyle = '#ffe9ba';
    ctx.beginPath();
    ctx.arc(px, bottom, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }
}
