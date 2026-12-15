import type { SceneFrame } from '../../viz/scene/Stage';
import { formatUtc } from './ledger.ts';

export type Stop = { id: string; name: string; state: string; start?: number | null };
type Context = CanvasRenderingContext2D;

const tau = 2 * Math.PI;
const brass = ['#633a20', '#f8ca83', '#87562d', '#462612', '#dca45c', '#fff1b5', '#a66a3a'];
const steel = ['#16222f', '#7e9ead', '#e2f2f1', '#3d5a6c', '#111c29', '#668899', '#263440'];

function finish(ctx: Context, x: number, y: number, w: number, h: number, colors: string[]) {
  const gradient = ctx.createLinearGradient(x, y, x + w, y + h);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}

function disc(ctx: Context, radius: number, color: string | CanvasGradient) {
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, tau);
  ctx.fillStyle = color;
  ctx.fill();
}

function plate(ctx: Context, x: number, y: number, w: number, h: number, color: string | CanvasGradient) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, Math.min(7, h / 4));
  ctx.fillStyle = color;
  ctx.fill();
}

function fit(ctx: Context, text: string, width: number) {
  if (ctx.measureText(text).width <= width) return text;
  let end = Math.min(text.length, Math.ceil(width / 4));
  while (end && ctx.measureText(text.slice(0, end) + '…').width > width) end--;
  return text.slice(0, end) + '…';
}

// The selector drives the exposed gears. Only an actual UTC reading sets the hand.
function dial(frame: SceneFrame, r: number, turn: number, time: number | null | undefined, history: boolean, stops: Stop[]) {
  const { ctx, sprite } = frame;
  const gold = finish(ctx, -r, -r * .6, 2 * r, r * 1.2, brass);
  const nickel = finish(ctx, -r, r, 2 * r, -2 * r, steel);
  ctx.save();
  ctx.shadowColor = '#000';
  ctx.shadowBlur = r * .16;
  ctx.shadowOffsetY = r * .085;
  disc(ctx, r, '#020608');
  ctx.restore();
  disc(ctx, r, nickel);
  disc(ctx, r * .985, '#08121b');
  disc(ctx, r * .96, gold);
  disc(ctx, r * .93, '#271607');

  ctx.save();
  ctx.rotate(turn * .17);
  for (let tooth = 0; tooth < 120; tooth++) {
    ctx.rotate(tau / 120);
    ctx.fillStyle = '#050a0ea6';
    ctx.fillRect(-r * .009, -.958 * r, r * .017, .03 * r);
    ctx.fillStyle = '#ffe7aec2';
    ctx.fillRect(.008 * r, -.958 * r, .004 * r, .028 * r);
  }
  ctx.restore();
  disc(ctx, r * .918, nickel);
  const enamel = ctx.createRadialGradient(-r * .33, -r * .5, 0, 0, 0, r);
  enamel.addColorStop(0, '#416275');
  enamel.addColorStop(.68, '#142432');
  enamel.addColorStop(1, '#030a11');
  disc(ctx, r * .902, enamel);
  disc(ctx, r * .646, gold);
  disc(ctx, r * .629, '#00070b');
  ctx.save();
  ctx.beginPath();
  ctx.arc(0, 0, .615 * r, 0, tau);
  ctx.clip();
  sprite('gear', -.26 * r, .22 * r, r * .95, -.59 * turn);
  sprite('gear', .385 * r, .1 * r, r * .63, .89 * turn);
  sprite('gear', .04 * r, -.42 * r, r * .72, .78 * turn);
  const glass = ctx.createRadialGradient(0, 0, 0, 0, 0, .62 * r);
  glass.addColorStop(0, '#08181b28');
  glass.addColorStop(.75, '#00262c40');
  glass.addColorStop(1, '#000510e6');
  disc(ctx, .62 * r, glass);
  ctx.restore();

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `600 ${Math.max(11, r * .079)}px ui-monospace, monospace`;
  for (let i = 0; i < 96; i++) {
    const angle = tau * i / 96;
    ctx.save();
    ctx.rotate(angle);
    ctx.fillStyle = i % 4 ? '#62808b' : '#ffdba2';
    const width = i % 4 ? 1 : 2;
    ctx.fillRect(-width / 2, -.883 * r, width, (i % 4 ? .028 : .065) * r);
    ctx.restore();
    if (i % (r < 160 ? 12 : 8) === 0) {
      ctx.fillStyle = '#e1edf0';
      ctx.fillText(String(i / 4).padStart(2, '0'), Math.sin(angle) * r * .748, -Math.cos(angle) * r * .748);
    }
  }
  if (time != null) {
    // Only starts on this UTC day belong on this dial. The drum disambiguates coincident marks.
    if (history) for (const stop of stops) {
      if (stop.start == null || Math.floor(stop.start / 86400) !== Math.floor(time / 86400)) continue;
      const angle = tau * (stop.start % 86400) / 86400;
      ctx.save();
      ctx.translate(Math.sin(angle) * r * .675, -Math.cos(angle) * r * .675);
      disc(ctx, Math.max(2.5, .015 * r), stop.state === 'failed' ? '#ff9269' : '#f5c779');
      ctx.restore();
    }
    ctx.save();
    ctx.rotate(frame.ease('utc', tau * (time % 86400) / 86400, 320));
    ctx.shadowColor = '#030608';
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 4;
    ctx.beginPath();
    ctx.moveTo(0, -.895 * r);
    ctx.lineTo(.042 * r, .19 * r);
    ctx.lineTo(0, .25 * r);
    ctx.lineTo(-.042 * r, .19 * r);
    ctx.closePath();
    ctx.fillStyle = finish(ctx, -.042 * r, 0, .084 * r, 0, brass);
    ctx.fill();
    ctx.fillStyle = '#81fff0';
    ctx.fillRect(-1, -.755 * r, 2, .65 * r);
    ctx.restore();
  }
  const lifted = frame.ease('pivot', frame.hover === 'dial' ? 1 : 0, 140);
  disc(ctx, .136 * r, gold);
  sprite('lens', 0, 0, (.32 + .03 * lifted) * r, turn * .23);
  const font = Math.max(12, r * .094);
  ctx.font = `600 ${font}px ui-monospace, monospace`;
  const stamp = time != null ? formatUtc(time).slice(11) : '—';
  const w = Math.max(.64 * r, ctx.measureText(stamp).width + 14);
  plate(ctx, -w / 2, r * .37 - font, w, 2 * font, gold);
  plate(ctx, -w / 2 + 2, r * .37 - font + 2, w - 4, 2 * font - 4, '#061319');
  ctx.fillStyle = '#a0fff4';
  ctx.fillText(stamp, 0, r * .37);
}

export function drawClock(
  frame: SceneFrame, stops: Stop[], index: number, time: number | null | undefined, history: boolean, empty: string,
) {
  const { ctx, width: w, height: h, sprite } = frame;
  const stacked = w < 570;
  const rackWidth = Math.min(stacked ? w - 42 : w * .4, 425);
  const y = stacked ? h - 88 : h / 2;
  const r = Math.min(stacked ? w * .425 : (w - rackWidth) * .41, (stacked ? h - 180 : h) * .45);
  if (r < 20 || rackWidth < 45) return;
  const x = stacked ? (w - rackWidth) / 2 : (w + 2 * r - rackWidth) / 2 + 18;
  const cx = stacked ? w / 2 : x - r - 39;
  const cy = stacked ? (h - 180) / 2 : y;
  const pitch = stacked ? 49 : Math.max(53, Math.min(78, h / 6));
  const slots = stacked || h < 340 || stops.length <= 3 ? 3 : 5;
  const center = Math.min(Math.max(0, stops.length - slots), Math.max(0, index - Math.floor(slots / 2)))
    + (Math.min(slots, Math.max(1, stops.length)) - 1) / 2;
  const offset = frame.ease('drum', center, 260);
  const turn = frame.ease('gears', Math.max(0, index) + Number(history), 350);
  const needleY = y + (frame.ease('needle', Math.max(0, index), 260) - offset) * pitch;

  // The two pressed rails sit under the clock and the sliding brass carriage.
  const rail = finish(ctx, 0, needleY - 6, 0, 12, brass);
  if (!stacked) {
    plate(ctx, cx, needleY - 6, x - cx, 12, rail);
    sprite('gear', cx + .79 * r, cy - .65 * r, .69 * r, -.67 * turn);
    sprite('gear', cx - .81 * r, cy + .57 * r, .77 * r, .6 * turn);
  }
  ctx.save();
  ctx.translate(cx, cy);
  dial(frame, r, turn, time, history, stops);
  ctx.restore();
  const hub = Math.max(20, r * .14);
  frame.hit('dial', history ? 'Show schedule' : 'Show run starts', cx - hub, cy - hub, hub * 2, hub * 2);

  const top = y - pitch * slots / 2;
  const height = slots * pitch;
  ctx.save();
  ctx.shadowColor = '#000d';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 10;
  plate(ctx, x - 11, top - 10, rackWidth + 22, height + 20, finish(ctx, x, top, rackWidth, height, steel));
  ctx.restore();
  plate(ctx, x - 8, top - 7, rackWidth + 16, height + 14, '#060d12');
  for (const side of [x - 7, x + rackWidth]) {
    plate(ctx, side, top, 7, height, finish(ctx, side, 0, 7, 0, brass));
    for (let j = 0; j < height / 6; j++) {
      ctx.fillStyle = '#30190494';
      ctx.fillRect(side, top + j * 6, 7, 1.5);
    }
    sprite('stud', side + 3.5, top - 1, 17);
    sprite('stud', side + 3.5, top + height, 17);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, top, rackWidth, height);
  ctx.clip();
  ctx.textBaseline = 'middle';
  if (!stops.length) {
    ctx.textAlign = 'center';
    ctx.font = '600 15px system-ui';
    ctx.fillStyle = '#cfdbdf';
    ctx.fillText(fit(ctx, empty, rackWidth - 16), x + rackWidth / 2, y);
  }
  const half = Math.floor(slots / 2);
  for (let i = Math.max(0, Math.floor(offset) - half); i <= Math.ceil(offset) + half; i++) {
    const stop = stops[i];
    if (!stop) continue;
    const middle = y + (i - offset) * pitch;
    const start = middle - pitch / 2;
    const chosen = i === index;
    const ink = chosen ? '#8affea' : '#e0edf2';
    const hover = frame.ease(`hover:${stop.id}`, frame.hover === stop.id ? 1 : 0, 130);
    const colors = chosen ? ['#467b80', '#173e46', '#0b2a34', '#062028'] : ['#405364', '#202f3d', '#16212c', '#090f18'];
    plate(ctx, x + 2, start + 1, rackWidth - 4, pitch - 3, finish(ctx, x, start, 0, pitch, colors));
    ctx.fillStyle = `rgba(108,239,223,${hover * .13})`;
    ctx.fillRect(x + 2, start + 1, rackWidth - 4, pitch - 3);
    ctx.save();
    ctx.translate(x + 20, middle);
    disc(ctx, 7, '#03090d');
    disc(ctx, 5, chosen ? '#64eedf' : stop.state === 'due' || stop.state === 'failed' ? '#ffba68' : '#728398');
    disc(ctx, 2, '#deffff');
    ctx.restore();
    ctx.textAlign = 'left';
    ctx.font = `600 ${Math.min(18, Math.max(14, pitch * .27))}px system-ui`;
    ctx.fillStyle = ink;
    ctx.fillText(fit(ctx, stop.name, rackWidth - 47), x + 35, middle - 9);
    ctx.fillStyle = stop.state === 'due' || stop.state === 'failed' ? '#ffc883' : '#b8cad3';
    ctx.font = '12px ui-monospace, monospace';
    const stamp = stop.start != null ? formatUtc(stop.start) : '';
    ctx.fillText(fit(ctx, stamp ? `${stop.state} · ${stamp}` : stop.state, rackWidth - 47), x + 35, middle + 11);
    if (start >= top - .5 && start + pitch <= top + height + .5) {
      frame.hit(stop.id, `${stop.name} · ${stop.state} ${stamp}`, x + 2, start + 1, rackWidth - 4, pitch - 3);
    }
  }
  ctx.restore();
  if (stops[index]) {
    ctx.strokeStyle = '#83eadbcc';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x - 1, needleY - pitch / 2, rackWidth + 2, pitch - 1, 4);
    ctx.stroke();
    plate(ctx, x - 14, needleY - 13, 14, 26, finish(ctx, x, needleY - 13, 0, 26, brass));
    sprite('stud', x - 7, needleY, 16);
  }
}
