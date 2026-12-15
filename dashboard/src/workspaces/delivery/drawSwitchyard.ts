import type { DeliveryInboxProjectV1 } from '../../contracts/generated.ts';
import type { SceneFrame } from '../../viz/scene/Stage';
import type { Gate, Track } from './switchyard.ts';
import { yardView } from './switchyard.ts';

type Brush = CanvasRenderingContext2D;
const ice = '#8ff7e8';
const amber = '#ffd28b';
const silver = '#bed3de';
const sans = '"IBM Plex Sans Variable", system-ui, sans-serif';
const mono = '"IBM Plex Mono", monospace';

function sheen(ctx: Brush, x: number, y: number, dx: number, dy: number, ...colors: string[]) {
  const gradient = ctx.createLinearGradient(x, y, x + dx, y + dy);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}

function pool(ctx: Brush, x: number, y: number, radius: number, color: string) {
  const light = ctx.createRadialGradient(x, y, 0, x, y, radius);
  light.addColorStop(0, color);
  light.addColorStop(1, 'transparent');
  ctx.fillStyle = light;
  ctx.fillRect(x - radius, y - radius, 2 * radius, 2 * radius);
}

function bench({ ctx, width: w, height: h, light, sprite }: SceneFrame) {
  ctx.fillStyle = sheen(ctx, 0, 0, w, h, '#081019', light ? '#324758' : '#1b3042', '#080f17');
  ctx.fillRect(0, 0, w, h);
  pool(ctx, w * .75, h * .17, w * .48, '#719aaf38');
  pool(ctx, w * .08, h * .86, w * .32, '#ab652622');
  ctx.fillStyle = '#00050c17';
  for (let x = 0; x < w; x += 4) ctx.fillRect(x, 0, 1, h);
  for (const y of [0, h - 9]) {
    ctx.fillStyle = sheen(ctx, 0, y, 0, 9, '#05090d', '#263946', '#536b79', '#080f14', '#0d151e');
    ctx.fillRect(0, y, w, 9);
    for (let x = 24; x < w; x += 156) sprite('stud', x, y + 4, 11);
  }
}

// Draw a track in local coordinates. The bed, sleepers and both rail caps
// share the same curve, including when the fork turns down on small screens.
function track(ctx: Brush, length: number, rise: number, gauge: number, hot: number, gap = false) {
  const path = new Path2D();
  path.moveTo(0, 0);
  path.bezierCurveTo(length * .46, 0, length * .45, rise, length, rise);
  const steel = sheen(ctx, 0, 0, length, 0, '#477381', '#e6faff', '#5e8391', '#bfd6de', '#557684');
  const stroke = (offset: number, thickness: number, paint: string | CanvasGradient) => {
    ctx.save();
    ctx.translate(0, offset);
    ctx.strokeStyle = paint;
    ctx.lineWidth = thickness;
    ctx.stroke(path);
    ctx.restore();
  };
  const r = gauge / 2;
  ctx.save();
  if (gap) ctx.setLineDash([8, 9]);
  stroke(6, gauge + 11, '#02060a82');
  stroke(2, gauge + 9, '#030b11');
  stroke(0, gauge + 6, '#112534');
  if (!gap) {
    ctx.setLineDash([4, Math.max(7, gauge * .54)]);
    stroke(1, gauge + 9, '#040a11');
    stroke(0, gauge + 8, '#50616a');
    ctx.setLineDash([]);
  }
  for (const side of [-r, r]) {
    stroke(side + 1.6, 4.5, '#02080e');
    stroke(side, 3.4, '#3b5460');
    stroke(side - .75, 1.7, steel);
  }
  if (hot > 0 && !gap) {
    ctx.globalAlpha *= hot;
    stroke(0, 4, '#168f88');
    stroke(-.7, 1.5, ice);
  }
  ctx.restore();
}

function fit(ctx: Brush, text: string, width: number) {
  if (ctx.measureText(text).width <= width) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (ctx.measureText(chars.slice(0, mid).join('') + '…').width > width) hi = mid;
    else lo = mid;
  }
  return chars.slice(0, lo).join('') + '…';
}

function carriage(frame: SceneFrame, t: Track, x: number, y: number, w: number, h: number, hot: number) {
  const { ctx, sprite } = frame;
  ctx.save();
  ctx.translate(x, y - h / 2 - hot * 3);
  const plate = new Path2D();
  plate.moveTo(13, 0);
  plate.lineTo(w - 16, 0);
  plate.lineTo(w, 16);
  plate.lineTo(w, h - 16);
  plate.lineTo(w - 16, h);
  plate.lineTo(13, h);
  plate.lineTo(0, h - 13);
  plate.lineTo(0, 13);
  plate.closePath();
  ctx.shadowColor = '#000a';
  ctx.shadowOffsetY = 9;
  ctx.shadowBlur = 12;
  ctx.fillStyle = '#020810';
  ctx.fill(plate);
  ctx.shadowColor = 'transparent';
  ctx.lineWidth = 5;
  ctx.strokeStyle = sheen(ctx, 0, 0, w, h, '#5f7985', '#cddde0', '#38444c', '#70533b', '#c8ab81', '#222e37');
  ctx.stroke(plate);
  ctx.fillStyle = sheen(ctx, 0, 0, 0, h, '#2a4252', '#122433', '#0a151e');
  ctx.fill(plate);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#070f16';
  ctx.stroke(plate);
  if (hot > 0) {
    ctx.save();
    ctx.globalAlpha = hot;
    ctx.shadowColor = ice;
    ctx.shadowBlur = 10;
    ctx.strokeStyle = ice;
    ctx.stroke(plate);
    ctx.restore();
  }
  for (const side of [10, w - 10]) sprite('stud', side, h * .5, 12);
  const left = 22;
  const room = w - left * 2;
  const size = h > 94 ? 17 : 15;
  ctx.textBaseline = 'middle';
  ctx.font = `600 14px ${mono}`;
  ctx.fillStyle = hot > .5 ? ice : '#fff0ce';
  ctx.fillText(t.number, left, 17, room);
  const numberWidth = ctx.measureText(t.number).width + 12;
  ctx.fillStyle = silver;
  ctx.font = `500 13px ${sans}`;
  if (room > numberWidth + 25) ctx.fillText(fit(ctx, t.project, room - numberWidth), left + numberWidth, 17);
  ctx.font = `600 ${size}px ${sans}`;
  ctx.fillStyle = '#f0f7fb';
  const first = fit(ctx, t.title, room);
  if (first !== t.title && h >= 96) {
    const split = first.lastIndexOf(' ');
    const end = split > first.length * .55 ? split : first.length - 1;
    ctx.fillText(t.title.slice(0, end), left, h / 2 - 9);
    ctx.fillText(fit(ctx, t.title.slice(end).trimStart(), room), left, h / 2 + 10);
  } else {
    ctx.fillText(first, left, h / 2);
  }
  ctx.font = `500 12px ${sans}`;
  ctx.fillStyle = t.row.state === 'current' ? silver : '#dfcaff';
  const status = `${t.state} · ${t.row.state}`;
  const active = t.attention ? `${t.attention} active` : '';
  const used = active ? ctx.measureText(active).width + 12 : 0;
  ctx.fillText(fit(ctx, status, room - used), left, h - 16);
  ctx.fillStyle = amber;
  ctx.textAlign = 'right';
  ctx.fillText(active, w - left, h - 16);
  ctx.restore();
}

function gate(frame: SceneFrame, g: Gate, x: number, y: number, radius: number, portrait: boolean) {
  const { ctx, sprite, width } = frame;
  ctx.save();
  ctx.translate(x, y);
  const r = radius;
  pool(ctx, 2, 7, r * 1.8, '#000d');
  if (g.active) {
    pool(ctx, 0, 0, r * 2.7, '#ff94266b');
    ctx.save();
    if (portrait) ctx.rotate(Math.PI / 2);
    const post = -r * 1.12;
    ctx.fillStyle = '#02060b';
    ctx.fillRect(post - 5, -r, 10, 2 * r + 4);
    ctx.fillStyle = sheen(ctx, post - 4, 0, 8, 0, '#81522d', '#ffdfa5', '#d78b38');
    ctx.fillRect(post - 4, -r, 8, 2 * r);
    ctx.fillStyle = '#3e2920';
    for (let v = -r + 2; v < r - 2; v += 9) ctx.fillRect(post - 4, v, 8, 4);
    ctx.restore();
  }
  sprite(g.gap ? 'socket' : 'knob', 0, 0, r * 2.45);
  ctx.beginPath();
  ctx.arc(0, -r * .08, r * .52, 0, Math.PI * 2);
  if (g.gap) {
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = silver;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  } else {
    const lens = ctx.createRadialGradient(-r * .17, -r * .29, 1, 0, 0, r * .6);
    lens.addColorStop(0, g.active ? '#fffbee' : '#c1d6e2');
    lens.addColorStop(.45, g.active ? '#ffc763' : '#3a5b6d');
    lens.addColorStop(1, g.active ? '#b8490a' : '#0b1a29');
    ctx.fillStyle = lens;
    ctx.shadowColor = g.active ? '#ffaf43' : '#000';
    ctx.shadowBlur = g.active ? 16 : 4;
    ctx.fill();
    ctx.shadowBlur = 0;
  }
  const tx = portrait ? 0 : r + 11;
  const ty = portrait ? r + 16 : -9;
  ctx.textAlign = portrait ? 'center' : 'left';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = '#02070a';
  ctx.shadowBlur = 4;
  ctx.fillStyle = silver;
  ctx.font = `500 12px ${mono}`;
  ctx.fillText(g.name.toUpperCase(), tx, ty);
  ctx.fillStyle = g.active ? amber : g.gap ? '#dacafa' : '#e1ecf3';
  ctx.font = `600 14px ${sans}`;
  const room = portrait ? width * .47 : width - x - tx - 8;
  ctx.fillText(g.reading, tx, ty + 18, room);
  if (g.coverage) {
    ctx.fillStyle = '#dfcaff';
    ctx.font = `500 12px ${sans}`;
    ctx.fillText(g.coverage, tx, ty + 34, room);
  }
  ctx.restore();
}

export function drawSwitchyard(frame: SceneFrame, tracks: Track[], start: number, selectedId: string | null) {
  const { ctx, width: w, height: h, hover, ease, sprite, hit } = frame;
  const { portrait, slots } = yardView(w, h, tracks.length, selectedId !== null);
  const origin = ease('position', Math.min(start, tracks.length - slots), 420);
  const pitch = ease(portrait ? 'vertical' : 'horizontal', (h - 24) / slots, 360);
  bench(frame);
  const first = Math.max(0, Math.floor(origin));
  const last = Math.min(tracks.length, Math.ceil(origin + (h - 24) / pitch));
  for (let i = first; i < last; i++) {
    const t = tracks[i]!;
    const hot = ease('pr:' + t.row.id, selectedId === t.row.id ? 1 : hover === t.row.id ? .7 : 0, 220);
    const offset = (i - origin) * pitch + 12;
    const middle = offset + pitch * .5;
    const x = portrait ? w * .5 : w * .49;
    const y = portrait ? offset + pitch * .404 : middle;
    const r = portrait ? Math.min(37, pitch * .092) : Math.min(42, pitch * .188);
    const gauge = r * .64;
    if (hot) pool(ctx, x, y, Math.min(w * .45, pitch * 1.5), `rgba(43,213,202,${hot * .18})`);
    const junction = Math.min(r * 2.78, w * (portrait ? .32 : .115));
    ctx.save();
    ctx.translate(x, y);
    if (portrait) ctx.rotate(Math.PI / 2);
    track(ctx, -(portrait ? pitch * .404 : x + 10), 0, gauge, hot);
    ctx.restore();
    for (const [g, side] of [[t.review, -1], [t.checks, 1]] as const) {
      const gx = portrait ? x + side * w * .248 : Math.min(w * (.72 + side * .052), w - r - 125);
      const gy = portrait ? offset + pitch * .676 : middle + side * pitch * .246;
      ctx.save();
      ctx.translate(x, y);
      if (portrait) ctx.rotate(Math.PI / 2);
      track(ctx, portrait ? gy - y : gx - x, portrait ? x - gx : gy - y, gauge, hot, g.gap);
      ctx.restore();
      gate(frame, g, gx, gy, r, portrait);
    }
    pool(ctx, x, y + 8, junction * .72, '#000c');
    sprite(hot > .5 ? 'lens' : 'disc', x, y, junction * (1 + .12 * hot), hot * .35);
    const plateW = portrait ? Math.min(w - 28, 414) : Math.min(w * .394, 596);
    const plateH = Math.min(116, portrait ? pitch * .295 : pitch * .72);
    carriage(frame, t, portrait ? (w - plateW) / 2 : x * .46 - plateW / 2,
      portrait ? offset + pitch * .184 : middle, plateW, plateH, hot);
    if (middle > 0 && middle < h) hit(t.row.id, t.label, 6, offset, w - 12, pitch);
  }
}

// With no admitted PR the rail belongs to an actual indexed checkout.
// It ends at a vacant receiver, with no review or CI branches.
export function drawRepositoryTrack(frame: SceneFrame, project: DeliveryInboxProjectV1, action: string) {
  const { ctx, width: w, height: h, hit, hover, sprite, ease } = frame;
  bench(frame);
  const portrait = w < 560;
  const hot = ease('focus', hover === project.project_id ? 1 : 0, 210);
  const size = Math.min(295, h * (portrait ? .31 : .49), w * (portrait ? .39 : .26));
  const x = w * (portrait ? .31 : .261);
  const y = h * (portrait ? .35 : .49);
  const ex = w * (portrait ? .712 : .765);
  const ey = h * (portrait ? .686 : .385);
  pool(ctx, x, y, size, `rgba(46,192,190,${.16 + hot * .2})`);
  ctx.save();
  ctx.translate(x, y);
  if (portrait) ctx.rotate(Math.PI / 2);
  track(ctx, portrait ? ey - y : ex - x, portrait ? x - ex : ey - y, size * .18, hot);
  ctx.restore();
  pool(ctx, x, y + size * .15, size * .68, '#01050aff');
  pool(ctx, ex, ey + size * .1, size * .5, '#01050aff');
  sprite('gear', x, y, size * 1.12, hot * .33);
  sprite('disc', x, y, size * .91, -hot * .29);
  sprite('lens', x, y, size * (.58 + hot * .07));
  sprite('socket', ex, ey, size * .77);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor = '#02060b';
  ctx.shadowBlur = 5;
  const textX = portrait ? w * .5 : x;
  const textY = portrait ? 23 : y + size * .59;
  ctx.font = `600 ${portrait ? 17 : 22}px ${sans}`;
  ctx.fillStyle = '#e0eff4';
  ctx.fillText(fit(ctx, project.label, w * (portrait ? .9 : .46)), textX, textY);
  ctx.font = `500 13px ${mono}`;
  ctx.fillStyle = ice;
  ctx.fillText(`HEAD · ${project.indexed_head_commit_id.slice(0, 12)}`, textX, textY + 23);
  ctx.font = `500 14px ${sans}`;
  ctx.fillStyle = silver;
  ctx.fillText(`Provider · ${project.provider_state.replaceAll('_', ' ')}`,
    portrait ? w * .5 : ex, portrait ? h - 28 : ey + size * .46);
  hit(project.project_id, `${action} · ${project.label} · ${project.branch_ref} · ${project.indexed_head_commit_id} · ${project.provider_state}`,
    6, 10, w - 12, h - 20);
}
