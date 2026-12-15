import type { SceneFrame } from '../../viz/scene/Stage.tsx';
import { formatShare } from './attribution.ts';
import { exactReading, type Contribution, type Measure, type Pivot } from './contributions.ts';

type Context = CanvasRenderingContext2D;
const brass = ['#41220e', '#bc7536', '#ffe4a6', '#cd8741', '#663517', '#a5682d', '#f6be76', '#48220e'];
const nickel = ['#17222a', '#719096', '#efffff', '#839895', '#2b424f', '#50646a', '#bfccc4', '#233137'];
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 4 });

function display(value: number, measure: Measure) {
  return (measure === 'usd' ? '$' : '') + compact.format(value);
}

function gradient(ctx: Context, x: number, y: number, dx: number, dy: number, stops: string[]) {
  const color = ctx.createLinearGradient(x, y, x + dx, y + dy);
  stops.forEach((stop, index) => color.addColorStop(index / (stops.length - 1), stop));
  return color;
}

function plate(ctx: Context, x: number, y: number, w: number, h: number, fill: string | CanvasGradient, radius = 3) {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fill();
}

function collar(ctx: Context, x: number, y: number, radius: number, h: number, metal: string[]) {
  const left = x - radius;
  plate(ctx, left, y, radius * 2, h, gradient(ctx, left, y, radius * 2, 0, metal), 3);
  plate(ctx, left, y, radius * 2, h,
    gradient(ctx, left, y, 0, h, ['#fff4c990', '#0000', '#0002', '#000a']));
  ctx.fillStyle = '#080b0f';
  ctx.fillRect(left, y + h - 3, radius * 2, 1);
  ctx.fillStyle = '#fff3ce70';
  ctx.fillRect(left, y + h - 2, radius * 2, 1);
}

// The glass, end caps and adjustment screw surround the calibrated part.
// Only the fluid between zero and the meniscus encodes a measurement.
function tube(
  frame: SceneFrame, x: number, top: number, base: number, r: number,
  level: number | null, active: boolean, glow: number, partial: boolean,
) {
  const { ctx } = frame;
  const height = base - top;
  const cap = Math.min(22, r * 0.5);
  const left = x - r;
  ctx.save();
  ctx.shadowColor = '#000c';
  ctx.shadowBlur = r * 0.7;
  ctx.shadowOffsetX = r * 0.22;
  ctx.shadowOffsetY = 12;
  plate(ctx, left - 6, top - cap, 2 * r + 12, height + cap * 2, '#04080d', 9);
  ctx.restore();
  // Two thin steel retaining rods and the enamel backing inside the glass.
  for (const side of [-1, 1]) {
    const rod = x + (r + 2) * side - 2;
    plate(ctx, rod, top - 3, 5, height + 7, gradient(ctx, rod, top, 5, 0, nickel));
  }
  plate(ctx, left, top, 2 * r, height,
    gradient(ctx, left, top, 2 * r, 0, ['#132332', '#020809', '#11222b', '#0c1c20', '#020608']));
  if (level === null) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, r * 2, height);
    ctx.clip();
    ctx.strokeStyle = '#a797c963';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let y = top; y < base + r * 2; y += 12) {
      ctx.moveTo(left, y);
      ctx.lineTo(left + r * 2, y - r * 2);
    }
    ctx.stroke();
    ctx.fillStyle = '#e6d9ff';
    ctx.textAlign = 'center';
    ctx.font = '500 28px system-ui';
    ctx.fillText('?', x, (top + base) / 2 + 9);
    ctx.restore();
  } else if (level < base) {
    const fluid = active
      ? ['#075860', '#7cfcf1', '#13b9b9', '#087176', '#084352', '#22c9be']
      : ['#834717', '#ffdc91', '#efa242', '#ac5217', '#612413', '#e9882a'];
    ctx.fillStyle = gradient(ctx, left, 0, r * 2, 0, fluid);
    ctx.fillRect(left, level, 2 * r, base - level);
    ctx.fillStyle = gradient(ctx, left, level, 0, base - level, ['#fffeea60', '#0000', '#03081675']);
    ctx.fillRect(left, level, 2 * r, base - level);
  }
  ctx.fillStyle = gradient(ctx, left, top, 2 * r, 0,
    ['#efffff55', '#ffffff05', '#b7efff39', '#fff0', '#fff0', '#0005', '#c4eeff42']);
  ctx.fillRect(left, top, 2 * r, height);
  ctx.fillStyle = '#ebffff77';
  ctx.fillRect(left + 0.34 * r, top, r * 0.065, height);
  ctx.fillStyle = '#f6ffffb0';
  for (let i = 0; i <= 40; i++) {
    const size = i % 5 === 0 ? 0.48 : 0.22;
    ctx.fillRect(x + r * (1 - size), base - height * i / 40, r * size, 1);
  }
  for (const y of [top - cap, base]) collar(ctx, x, y, r * 1.24, cap, brass);
  collar(ctx, x, top - cap - 7, r, 7, nickel);
  collar(ctx, x, base + cap, r * 1.08, 7, nickel);
  frame.sprite('knob', x, top - cap, cap * 1.9);
  if (level !== null) {
    const ink = active ? '#84fff2' : '#ffe4a3';
    ctx.save();
    ctx.shadowBlur = 7 + glow * 15;
    ctx.shadowColor = active ? '#25fff3' : '#ffad4a';
    ctx.fillStyle = ink;
    ctx.fillRect(left - 4, level - 1, 2 * r + 8, 2);
    ctx.restore();
    if (partial) {
      ctx.fillStyle = '#f5cb87';
      for (let y = top + 3; y < base - 2; y += 8) ctx.fillRect(left - 5, y, 3, 4);
    }
  }
}

function fit(ctx: Context, label: string, width: number) {
  if (ctx.measureText(label).width <= width) return label;
  let end = Math.min(48, label.length);
  while (end > 0 && ctx.measureText(label.slice(0, end) + '…').width > width) end--;
  return label.slice(0, end) + '…';
}

/** This dial always reads priced events over observed events, independent
 * of the unit on the column bank. */
function coverageDial(frame: SceneFrame, row: Contribution, x: number, y: number, r: number) {
  const { ctx } = frame;
  const coverage = row.events ? row.priced / row.events : null;
  const angle = (fraction: number) => (fraction * 1.5 + 0.75) * Math.PI;
  ctx.save();
  ctx.translate(x, y);
  ctx.shadowColor = '#000e';
  ctx.shadowBlur = r * 0.16;
  ctx.shadowOffsetY = r * 0.12;
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.96, 0, 2 * Math.PI);
  ctx.fillStyle = '#020609';
  ctx.fill();
  ctx.shadowBlur = ctx.shadowOffsetY = 0;
  frame.sprite('socket', 0, 0, r * 2);
  const glass = ctx.createRadialGradient(-r * 0.25, -r * 0.34, 0, 0, 0, r * 0.74);
  glass.addColorStop(0, '#244251');
  glass.addColorStop(1, '#071016');
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.72, 0, Math.PI * 2);
  ctx.fillStyle = glass;
  ctx.fill();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#d3e1e3';
  ctx.font = '500 ' + Math.max(11, r * 0.064) + 'px "IBM Plex Mono", monospace';
  for (let i = 0; i <= 100; i++) {
    const a = angle(i / 100);
    const major = i % 10 === 0;
    ctx.save();
    ctx.rotate(a);
    ctx.fillStyle = coverage !== null && i <= coverage * 100 ? '#74efe3' : '#a49aba';
    ctx.fillRect(r * 0.68, -1, -r * (major ? 0.092 : 0.041), major ? 2.6 : 1.2);
    ctx.restore();
    if (i % 25 === 0) ctx.fillText(String(i), Math.cos(a) * r * 0.49, Math.sin(a) * r * 0.49);
  }
  if (coverage !== null) {
    ctx.save();
    ctx.rotate(angle(frame.ease('coverage', coverage, 450)));
    ctx.beginPath();
    ctx.moveTo(-r * 0.24, -r * 0.039);
    ctx.lineTo(r * 0.69, 0);
    ctx.lineTo(-r * 0.24, r * 0.039);
    ctx.closePath();
    ctx.fillStyle = gradient(ctx, 0, -r * 0.04, 0, r * 0.08, brass);
    ctx.shadowOffsetY = 3;
    ctx.shadowBlur = 5;
    ctx.fill();
    ctx.restore();
  }
  frame.sprite('lens', 0, 0, r * 0.36);
  ctx.fillStyle = '#f1fffc';
  ctx.font = '600 ' + r * 0.135 + 'px system-ui';
  ctx.fillText(formatShare(coverage), 0, r * 0.34, r * 0.5);
  ctx.font = '500 ' + Math.max(12, r * 0.078) + 'px system-ui';
  ctx.fillStyle = '#bdd2d9';
  ctx.fillText('Events included', 0, r * 0.51, r * 0.67);
  ctx.restore();
}

export function drawGauges(
  frame: SceneFrame, rows: Contribution[], position: number,
  measure: Measure, limit: number | null, pivot: Pivot,
) {
  const { ctx, width, height } = frame;
  const gutter = width < 480 ? 63 : 92;
  const dial = width >= 740 && position >= 0 ? Math.min(width * 0.19, height * 0.46) : 0;
  const span = Math.max(1, width - gutter - 12 - dial * 2.1);
  const slots = Math.min(rows.length, Math.max(1, Math.floor(span / (width < 480 ? 108 : 146))));
  const pitch = Math.min(span / slots, Math.max(240, width * 0.32));
  const origin = gutter + (span - slots * pitch) / 2;
  const r = Math.min(pitch * 0.24, height * 0.095, 66);
  const top = Math.max(51, height * 0.12);
  const base = height - (pivot === 'provider' ? 87 : 106);
  const travel = base - top;
  const start = Math.min(rows.length - slots, Math.max(0, position - Math.floor((slots - 1) / 2)));
  const offset = frame.ease('carriage-' + pivot, start, 280);
  const center = (index: number) => origin + (index - offset + 0.5) * pitch;
  const focusX = frame.ease('focus', origin + (position - start + 0.5) * pitch, 240);
  const light = ctx.createRadialGradient(focusX, base, 0, focusX, base, height * 1.2);
  light.addColorStop(0, '#168d9147');
  light.addColorStop(1, '#0d3d5000');
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.font = '500 12px "IBM Plex Mono", monospace';
  const divisions = limit && measure !== 'usd' && limit < 10
    ? limit
    : travel > 270 ? 5 : 2;
  if (limit !== null) {
    for (let i = 0; i <= (limit ? divisions * 10 : 0); i++) {
      const y = base - travel * i / (divisions * 10);
      ctx.fillStyle = i % 10 ? '#63828a' : '#b2cdd5';
      ctx.fillRect(gutter - (i % 10 ? 5 : 10), y, i % 10 ? 5 : 10, 1);
      if (i % 10 === 0) {
        ctx.fillStyle = '#d8e6e8';
        ctx.fillText(display(limit * i / (divisions * 10), measure), gutter - 13, y, gutter - 16);
        ctx.fillStyle = i === 0 ? '#d7c594bd' : '#c0d9eb36';
        ctx.fillRect(gutter, y, span, 1);
      }
    }
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(gutter, 0, span, height);
  ctx.clip();
  // One rail and a moving optical index across all the glass columns.
  const track = top - 19;
  plate(ctx, gutter, track - 5, span, 10, gradient(ctx, 0, track - 5, 0, 10, nickel));
  for (let x = gutter + 4; x < gutter + span; x += 6) {
    ctx.fillStyle = '#050f19bd';
    ctx.fillRect(x, track - 3, 2, 5);
  }
  if (position >= 0) collar(ctx, focusX, track - 10, r + 10, 20, brass);
  ctx.textAlign = 'center';
  const first = Math.max(0, Math.floor(offset));
  const last = Math.min(rows.length, Math.ceil(offset + slots));
  for (let index = first; index < last; index++) {
    const row = rows[index]!;
    const x = center(index);
    const value = row[measure];
    const level = value === null ? null : base - (limit ? travel * value / limit : 0);
    const active = index === position;
    const glow = frame.ease('light-' + row.id, frame.hover === row.id || active ? 1 : 0, 200);
    const partial = measure === 'usd' && row.usd !== null && row.priced < row.events;
    tube(frame, x, top, base, r, level, active, glow, partial);
    const w = Math.min(240, pitch - 8);
    const y = height - (pivot === 'provider' ? 53 : 72);
    plate(ctx, x - w / 2, y, w, height - y - 4, gradient(ctx, 0, y, 0, 50, ['#233340', '#0c131b']));
    ctx.fillStyle = active ? '#71ffea' : `rgba(227, 245, 255, ${0.36 + glow * 0.64})`;
    ctx.fillRect(x - w / 2 + 3, y, w - 6, 1 + glow);
    ctx.fillStyle = active ? '#91fff3' : '#f5f1e9';
    ctx.font = '600 14px system-ui';
    ctx.fillText(fit(ctx, row.name, w - 8), x, y + 14);
    if (pivot !== 'provider') {
      ctx.font = '12px system-ui';
      ctx.fillStyle = '#c4d5df';
      ctx.fillText(fit(ctx, row.provider, w - 8), x, y + 32);
    }
    const reading = value === null ? measure === 'usd' ? 'Unpriced' : 'Unknown' : display(value, measure);
    ctx.fillStyle = value === null ? '#decfff' : active ? '#a8fff2' : '#ffdb93';
    ctx.font = '500 13px "IBM Plex Mono", monospace';
    ctx.fillText(reading + (partial ? ' · partial' : ''), x, height - 19, w - 6);
    const left = Math.max(gutter, x - pitch / 2);
    const right = Math.min(gutter + span, x + pitch / 2);
    if (right - left >= pitch * 0.5) {
      const label = pivot === 'provider' ? row.provider : row.provider + ', ' + row.name;
      frame.hit(row.id, label + ', ' + exactReading(row), left + 2, 5, right - left - 4, height - 10);
    }
  }
  ctx.restore();
  const current = rows[position];
  if (dial && current) coverageDial(frame, current, width - dial * 1.06 - 6, height / 2, dial);
}
