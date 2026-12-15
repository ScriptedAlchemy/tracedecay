import type { SceneFrame } from '../../viz/scene/Stage';
import { LANE_BY_ID } from './laneChrome.ts';
import { laneStateDetail, type ExplorerLaneReadModel } from './laneModel.ts';
import type { Hit, LaneId } from './model.ts';

type Track = { read: ExplorerLaneReadModel; rows: readonly Hit[]; index: number };
type Context = CanvasRenderingContext2D;
const tau = Math.PI * 2;
const heads = {
  code: { tile: 'lens', ink: '#76f4e8', y: 0.5 },
  sessions: { tile: 'reel', ink: '#ffc783', y: 1 / 6 },
  knowledge: { tile: 'prism', ink: '#c9b5ff', y: 5 / 6 },
} as const;

function ring(ctx: Context, radius: number, width: number, stroke: string | CanvasGradient) {
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, tau);
  ctx.lineWidth = width;
  ctx.strokeStyle = stroke;
  ctx.stroke();
}

function sheen(ctx: Context, r: number, brass: boolean) {
  const gradient = ctx.createLinearGradient(-r * 0.6, -r, r * 0.6, r);
  const colors = brass
    ? ['#794325', '#ffe4ad', '#ab6b3a', '#382b26', '#e7af63', '#64452e', '#211817']
    : ['#193146', '#bfd1da', '#526777', '#12202b', '#82939e', '#304858', '#060f18'];
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}

function glow(ctx: Context, x: number, y: number, r: number, color: string) {
  const light = ctx.createRadialGradient(x, y, 0, x, y, r);
  light.addColorStop(0, color);
  light.addColorStop(1, color.slice(0, 7) + '00');
  ctx.fillStyle = light;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

function ticks(ctx: Context, r: number, count: number, length: number, color: string) {
  ctx.save();
  ctx.beginPath();
  for (let i = 0; i < count; i++) {
    ctx.moveTo(0, -r);
    ctx.lineTo(0, length * (i % 5 ? 0.38 : 1) - r);
    ctx.rotate(tau / count);
  }
  ctx.lineWidth = Math.max(1, r / count * 0.7);
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.restore();
}

// All three apertures sit in one graduated, recessed instrument bed.
function bed(frame: SceneFrame, cx: number, cy: number, radius: number) {
  const { ctx, width, height, light } = frame;
  const base = ctx.createLinearGradient(0, 0, width * 0.55, height);
  base.addColorStop(0, light ? '#334959' : '#192b37');
  base.addColorStop(0.54, light ? '#152c3b' : '#0c1a27');
  base.addColorStop(1, '#040b12');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);
  ctx.save();
  ctx.translate(cx, cy);
  const steel = sheen(ctx, radius, false);
  const brass = sheen(ctx, radius, true);
  glow(ctx, 0, 0, radius * 1.55, '#02060cfe');
  ring(ctx, radius * 1.12, 2, '#52677766');
  ring(ctx, radius * 1.1, 5, '#020509');
  ring(ctx, radius * 1.09, 1.5, brass);
  ring(ctx, radius, radius * 0.14, '#182b38');
  ring(ctx, radius * 1.066, radius * 0.018, steel);
  ticks(ctx, radius * 1.04, 240, radius * 0.075, '#9ab2bca6');
  ring(ctx, radius * 0.94, 3, steel);
  ring(ctx, radius * 0.916, 4, '#00060b');
  ring(ctx, radius * 0.91, 1.5, brass);
  ring(ctx, radius * 0.78, 1, '#45606f99');
  ring(ctx, radius * 0.5, 4, steel);
  for (let i = 0; i < 12; i++) {
    const a = (i + 0.5) * tau / 12;
    frame.sprite('stud', Math.cos(a) * radius * 0.85, Math.sin(a) * radius * 0.85, radius * 0.068);
  }
  ctx.restore();
}

function objective(frame: SceneFrame, track: Track, x: number, y: number, r: number, hot: number) {
  const { ctx } = frame;
  const { lane } = track.read;
  const { tile, ink } = heads[lane];
  const turn = frame.ease(lane + '-wheel', track.index * 0.23, 370);
  ctx.save();
  ctx.translate(x, y);
  glow(ctx, r * 0.1, r * 0.25, r * 1.5, '#000000ff');
  ctx.shadowColor = '#000a';
  ctx.shadowBlur = r * 0.14;
  ctx.shadowOffsetY = r * 0.1;
  ring(ctx, r * 0.87, r * 0.26, '#060e16');
  ctx.shadowColor = 'transparent';
  const steel = sheen(ctx, r, false);
  ring(ctx, r, Math.max(2, r * 0.03), steel);
  ring(ctx, r * 0.94, r * 0.04, sheen(ctx, r, true));
  ctx.rotate(turn);
  ticks(ctx, r * 0.895, r > 90 ? 120 : 60, r * 0.08, '#bdd6df');
  ctx.rotate(-turn);
  ring(ctx, r * 0.775, 3, steel);
  ctx.globalAlpha *= track.rows.length ? 1 : 0.43;
  frame.sprite(tile, 0, 0, 1.88 * r, lane === 'sessions' ? turn : 0);
  if (track.rows.length) {
    glow(ctx, 0, 0, r * 1.28, ink + '32');
    ctx.shadowBlur = 12;
    ctx.shadowColor = ink;
    ring(ctx, r * 0.81, 1.5 + hot * 2, hot ? '#74fff1' : ink);
    ctx.shadowColor = 'transparent';
    ctx.rotate(turn);
    ctx.strokeStyle = '#ebffff';
    ctx.lineWidth = Math.max(2, r * 0.035);
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.965, -0.27, 0.27);
    ctx.stroke();
  }
  ctx.restore();
}

function textLine(ctx: Context, text: string, x: number, y: number, width: number, end = false) {
  const line = text.replace(/\s+/g, ' ');
  if (ctx.measureText(line).width <= width) return ctx.fillText(line, x, y);
  const chars = Array.from(line);
  let lo = 0;
  let hi = chars.length;
  const clip = (n: number) => end ? '…' + chars.slice(chars.length - n).join('') : chars.slice(0, n).join('') + '…';
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (ctx.measureText(clip(mid)).width <= width) lo = mid;
    else hi = mid;
  }
  ctx.fillText(clip(lo), x, y);
}

export function reading({ read, rows }: Track) {
  if (read.state === 'pending') return 'Reading';
  if (read.state !== 'ready' && read.state !== 'partial') return read.state.replaceAll('_', ' ');
  if (read.state === 'partial' || read.unreadableRows) return `Partial · ${rows.length} shown`;
  if (read.coverageNote) return `${rows.length} shown · ${read.coverageNote}`;
  if (rows.length < read.hits.length) return `${rows.length} shown · ${read.hits.length} loaded`;
  if (!rows.length) return 'Served empty';
  return read.reportedTotal != null
    ? `${rows.length} of ${read.reportedTotal} loaded`
    : `${rows.length} loaded`;
}

// Positions are local to a source. Each stop corresponds to one real row,
// including the separate message and summary orderings in Sessions.
export function rankWindow(width: number, loaded: number, index: number) {
  const capacity = Math.max(1, Math.floor(width / 44));
  const count = Math.min(capacity, loaded);
  const start = Math.min(loaded - count, Math.max(0, index - Math.floor(count / 2)));
  const gap = count ? Math.min(width / count, 76) : 0;
  return { start, count, gap };
}

function rail(frame: SceneFrame, track: Track, x: number, y: number, width: number) {
  const { ctx, hover } = frame;
  const { rows, index, read } = track;
  const ink = heads[read.lane].ink;
  const { start, count, gap } = rankWindow(width, rows.length, index);
  if (!count) return;
  const cursor = frame.ease(read.lane + '-stop', index - start, 330);
  const guide = ctx.createLinearGradient(x, y - 5, x, y + 5);
  guide.addColorStop(0, '#020a0f');
  guide.addColorStop(0.33, '#607481');
  guide.addColorStop(0.5, '#132730');
  guide.addColorStop(0.85, '#000609');
  guide.addColorStop(1, '#647789');
  ctx.fillStyle = guide;
  ctx.fillRect(x, y - 5, width, 10);
  ctx.fillStyle = ink;
  ctx.fillRect(x, y - 1, gap * (cursor + 0.5), 1.6);
  for (let i = 0; i < count; i++) {
    const hit = rows[start + i]!;
    const px = x + (i + 0.5) * gap;
    const hot = hover === hit.key;
    const current = i + start === index;
    const radius = hot || current ? 9 : 6;
    ctx.save();
    ctx.translate(px, y);
    ring(ctx, radius, 3, sheen(ctx, radius, true));
    ctx.fillStyle = hot || current ? '#92fff3' : ink;
    ctx.shadowBlur = current ? 15 : 5;
    ctx.shadowColor = ink;
    ctx.beginPath();
    ctx.arc(0, 0, radius - 2, 0, tau);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.textAlign = 'center';
    ctx.font = '12px ui-monospace, monospace';
    ctx.fillStyle = hot || current ? '#ffffff' : '#bdced6';
    const prefix = read.lane !== 'sessions' ? '#' : hit.raw.node_id && !hit.raw.message_id ? 'S' : 'M';
    ctx.fillText(prefix + hit.rank, 0, 25);
    ctx.restore();
    if (!current) {
      frame.hit(hit.key, `${LANE_BY_ID[read.lane].label}, #${hit.rank} in ${hit.orderLabel}, ${hit.title}`,
        px - gap / 2, y - 16, gap, 44);
    }
  }
  ctx.save();
  ctx.translate(x + (cursor + 0.5) * gap, y);
  ring(ctx, 13, 1.5, '#88fff6');
  ctx.restore();
}

export function paintOptics(frame: SceneFrame, tracks: Track[], solo: LaneId | undefined, searching: boolean) {
  const { width: w, height: h, ctx, ease, hover } = frame;
  const narrow = w < 660;
  const cx = w * (narrow ? 0.18 : 0.2);
  const radius = Math.min(h * 0.39, w * 0.24);
  const orbit = ease('zoom', solo ? 1 : 0, 480);
  bed(frame, cx + (w / 2 - cx) * orbit, h * (0.5 - orbit * 0.14),
    radius + (Math.min(h * 0.34, w * 0.41) - radius) * orbit);

  for (const track of tracks) {
    const { read, rows, index } = track;
    const lane = read.lane;
    const { ink, y } = heads[lane];
    const spec = LANE_BY_ID[lane];
    const active = rows[index];
    const id = active?.key ?? 'coverage-' + lane;
    const preview = rows.find((row) => row.key === hover);
    const shown = preview ?? active;
    const hot = ease(lane + '-hover', hover === id || preview ? 1 : 0, 175);
    const zoom = ease(lane + '-zoom', solo === lane ? 1 : 0, 480);
    const scale = lane === 'code' ? 1 : 0.68;
    const r0 = Math.min(h * 0.206 * scale, w * (narrow ? 0.145 : 0.164));
    const radius = r0 + (Math.min(h * 0.263, w * 0.32) - r0) * zoom;
    const x0 = lane === 'code' ? cx : w * (narrow ? 0.205 : 0.385);
    const lensX = x0 + (w / 2 - x0) * zoom;
    const lensY = h * (y + (0.36 - y) * zoom);
    const margin = Math.max(12, w * 0.04);
    const left = x0 + r0 + Math.min(36, w * 0.05);
    const x = left + (Math.max(margin, w * 0.12) - left) * zoom;
    const baseline = lensY + h * zoom * 0.41;
    const width = Math.max(32, w - x - margin - (x - margin) * zoom);
    const selected = !solo || lane === solo;
    const alpha = ease(lane + '-visible', selected ? 1 : 0, 180);
    if (alpha === 0) continue;
    ctx.save();
    ctx.globalAlpha = alpha;
    if (active) {
      glow(ctx, lensX, lensY, radius * 1.7, ink + '3c');
      if (zoom < 1) {
        ctx.save();
        ctx.globalAlpha *= 1 - zoom;
        const beam = ctx.createLinearGradient(lensX, 0, w, 0);
        beam.addColorStop(0, ink + '44');
        beam.addColorStop(0.7, ink + '09');
        beam.addColorStop(1, ink + '00');
        ctx.fillStyle = beam;
        ctx.beginPath();
        ctx.moveTo(lensX, lensY);
        ctx.lineTo(w, lensY - 84);
        ctx.lineTo(w, lensY + 68);
        ctx.fill();
        ctx.restore();
      }
    }
    objective(frame, track, lensX, lensY, radius, hot);
    const title = shown?.title ?? reading(track);
    const context = shown
      ? shown.context ?? shown.body ?? shown.facet ?? shown.titleField
      : laneStateDetail(read) ?? (read.state === 'pending' ? spec.browseLabel : 'Inspect coverage');
    // Darken the glass behind the inscription where it crosses the dial.
    const shade = ctx.createLinearGradient(x - 12, 0, w, 0);
    shade.addColorStop(0, '#06132200');
    shade.addColorStop(0.06, '#061322a0');
    shade.addColorStop(1, '#06132200');
    ctx.fillStyle = shade;
    ctx.fillRect(x - 12, baseline - 61, width + 12, 87);
    ctx.shadowColor = '#000b';
    ctx.shadowBlur = 8;
    ctx.fillStyle = ink;
    ctx.font = '600 14px "IBM Plex Sans Variable", system-ui, sans-serif';
    const caption = !searching && width > 390 ? `  ·  ${spec.browseLabel}` : '';
    textLine(ctx, active ? `${spec.label}  ·  ${reading(track)}${caption}` : spec.label, x, baseline - 40, width);
    ctx.fillStyle = hot ? '#99fff6' : '#f6fbff';
    const size = Math.max(16, Math.min(lane === 'code' || solo ? 30 : 24, width / 19, h / 19));
    ctx.font = `600 ${size}px "Archivo Variable", system-ui, sans-serif`;
    textLine(ctx, title, x, baseline - 6, width);
    ctx.font = '13px "IBM Plex Mono", ui-monospace, monospace';
    ctx.fillStyle = '#ccdae3';
    textLine(ctx, context, x, baseline + 15, width, lane === 'code' && !!active?.context);
    ctx.shadowBlur = 0;
    if (selected) {
      const label = active
        ? `${spec.label}, ${searching ? active.orderLabel : spec.browseLabel}, #${active.rank}, ${active.title}, ${active.context ?? active.facet ?? active.titleField}, ${reading(track)}`
        : `${spec.label}, ${title}, ${context}, inspect coverage`;
      const hitX = Math.max(0, Math.min(x, lensX - radius));
      const halfBand = Math.min(h / 6, Math.max(radius, 69));
      const top = solo ? Math.min(lensY - radius, baseline - 59) : lensY - halfBand;
      const bottom = solo ? baseline + 69 : lensY + halfBand;
      frame.hit(id, label, hitX, top, x + width - hitX, bottom - top);
      rail(frame, track, x, baseline + 41, width);
    }
    ctx.restore();
  }
}
