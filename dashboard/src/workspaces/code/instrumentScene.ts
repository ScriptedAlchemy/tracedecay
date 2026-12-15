import type { SceneFrame } from '../../viz/scene/Stage';
import { editorLocation } from './instrumentGraph';
import { displayName } from './hubs';
import { lensTitle, type Board } from './instrumentGraph';
import { chassis, optic, type Mount, type Project } from './instrumentOptics';

export const home = { roll: -.063, tilt: .8, zoom: 1, x: 0, y: 0 };
export type Camera = typeof home;
export const clamp = (value: number, bound: number) => Math.max(-bound, Math.min(bound, value));
const sockets = [
  [-.28,.08], [.26,-.16], [-.75,-.16], [.72,.12],
  [-.45,-.65], [.57,-.67], [.05,-.67], [-.64,.57], [.48,.58], [-.035,.59],
] as const;

function cable(ctx: CanvasRenderingContext2D, a: Mount, b: Mount, hot: boolean, primary: boolean) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  const gauge = Math.max(1.8, Math.min(5, length / 82)) * (primary ? 1.55 : 1);
  const bow = Math.min(length * .26, 65);
  ctx.save();
  ctx.translate(a.x, a.y);
  ctx.rotate(Math.atan2(dy, dx));
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(length * .42, -bow, length * .58, bow, length, 0);
  function strand(paint: string, width: number) {
    ctx.strokeStyle = paint;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  ctx.shadowColor = '#000e';
  ctx.shadowBlur = gauge * 2;
  ctx.shadowOffsetY = gauge * 2.3;
  strand('#010911', gauge + 4);
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
  strand('#6d847f', gauge + 1.6);
  strand(primary ? '#9c541d' : '#154a58', gauge);
  const core = hot ? '#fffbdc' : primary ? '#ffc47a' : '#69dada';
  ctx.shadowColor = core;
  ctx.shadowBlur = hot ? 15 : primary ? 10 : 4;
  strand(core, gauge * .58);
  ctx.shadowBlur = 0;
  // Swaged collars seat on the endpoint tangent just beyond each foot.
  for (const end of [a,b]) {
    ctx.save();
    if (end === b) {
      ctx.translate(length, 0);
      ctx.rotate(Math.PI);
    }
    const t = Math.min(.32, end.r / Math.max(1, length));
    ctx.translate(length * t, -3 * t * (1 - t) * (1 - 2 * t) * bow);
    ctx.rotate(Math.atan2(-3 * bow * (1 - 6 * t + 6 * t * t), length));
    const metal = ctx.createLinearGradient(0, -gauge * 1.6, 0, gauge * 1.6);
    metal.addColorStop(0, '#825035');
    metal.addColorStop(.25, '#ffe0ab');
    metal.addColorStop(.52, '#99562b');
    metal.addColorStop(1, '#362117');
    ctx.fillStyle = metal;
    ctx.fillRect(0, -gauge * 1.6, gauge * 3, gauge * 3.2);
    ctx.fillStyle = '#09101a';
    ctx.fillRect(gauge * 2, -gauge * 1.6, 1, gauge * 3.2);
    ctx.restore();
  }
  ctx.restore();
}

interface Box { x: number; y: number; w: number; h: number }
function clear(box: Box, others: Box[]) {
  return !others.some(b => b.x < box.x + box.w + 3 && box.x < b.x + b.w + 3 &&
    b.y < box.y + box.h + 3 && box.y < b.y + b.h + 3);
}

function plaque(ctx: CanvasRenderingContext2D, box: Box, label: string, amber: boolean, hot: boolean) {
  const { x, y, w, h } = box;
  const plate = ctx.createLinearGradient(0, y, 0, y + h);
  plate.addColorStop(0, amber ? '#4b3524' : '#243e50');
  plate.addColorStop(1, '#08121b');
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 5);
  ctx.shadowColor = '#000e';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetY = 5;
  ctx.fillStyle = plate;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = hot ? '#fcffff' : amber ? '#dfab60' : '#638994';
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = amber ? '#ffdfa6' : '#e9fafb';
  ctx.fillText(label, x + w / 2, y + h / 2 + 1);
  ctx.restore();
}

function fit(ctx: CanvasRenderingContext2D, label: string, width: number, tail = false) {
  if (ctx.measureText(label).width <= width) return label;
  const chars = Array.from(label);
  let keep = Math.min(32, chars.length);
  const trim = () => tail ? '…' + chars.slice(chars.length - keep).join('') : chars.slice(0, keep).join('') + '…';
  while (keep && ctx.measureText(trim()).width > width) keep--;
  return trim();
}

export function drawInstrument(frame: SceneFrame, board: Board | undefined, camera: Camera, pin: string | null, route?: string) {
  const { width, height, ctx, ease, hover, hit } = frame;
  const portrait = height > width;
  ctx.imageSmoothingQuality = 'high';
  const roll = ease('roll', camera.roll, 140);
  const tilt = ease('tilt', camera.tilt, 140);
  const zoom = ease('zoom', camera.zoom * (route != null ? 1.5 : pin ? 1.08 : 1), 430);
  const x = ease('panX', camera.x * width, 140);
  const y = ease('panY', camera.y * height, 140);
  const w = .44 * width * zoom;
  const h = .40 * height * zoom;
  const project: Project = (u,v,z = 0) => {
    const slope = Math.sqrt(1 - tilt ** 2);
    const perspective = 1 / (1 - .16 * v * slope);
    const px = u * w * perspective;
    const py = v * h * perspective * tilt / home.tilt - z * slope * zoom;
    return {
      x: width * .5 + px * Math.cos(roll) - py * Math.sin(roll) + x,
      y: height * .48 + py * Math.cos(roll) + px * Math.sin(roll) + y,
    };
  };
  chassis(frame, project);
  if (!board) {
    // Continue the selected lens's travel through an in-flight slice read
    // without keeping a stale symbol or stale edges on the glass.
    if (pin) {
      const [sx, sy] = sockets[0];
      ease('u:' + pin, portrait ? -sy : sx, 460);
      ease('v:' + pin, portrait ? sx : sy, 460);
    }
    return;
  }
  const { lenses, fibers } = board;
  const mounts = new Map<string, Mount>();
  const span = Math.min(Math.max(w, h) * .168, Math.min(w, h) * .285);
  const hotRoute = route ?? (hover?.startsWith('link:') ? hover : undefined);
  const lit = fibers.find(fiber => fiber.id === hotRoute);
  const stations = lenses.map((node, i) => {
    const [sx, sy] = sockets[i]!;
    const u = ease('u:' + node.id, lenses.length === 1 ? 0 : portrait ? -sy : sx, 460);
    const v = ease('v:' + node.id, lenses.length === 1 ? 0 : portrait ? sx : sy, 460);
    const active = hover === 'lens:' + node.id || lit?.from === node || lit?.to === node;
    const rise = ease('rise:' + node.id, active ? 1 : 0, 200);
    const size = lenses.length === 1 ? 1.66 : lenses.length === 2 ? 1.27 : i === 0 ? 1 : i === 1 ? .85 : .5;
    const r = span * size * (1 + .11 * v);
    const lift = r * (.24 + .19 * rise) * Math.sqrt(1 - tilt ** 2);
    const deck = project(u, v);
    const p = { x: deck.x, y: deck.y - lift, r, depth: v, lift };
    mounts.set(node.id, p);
    return { node, p, rise, active, amber: i === 0 };
  });

  let primaryLabelPlaced = false;
  const occupied = stations.map(({ p }) => ({
    x: p.x - p.r * 1.18, y: p.y - p.r * tilt, w: 2.36 * p.r, h: 2.2 * p.r * tilt,
  }));
  const links = fibers.map((fiber, i) => {
    const a = mounts.get(fiber.from.id)!;
    const b = mounts.get(fiber.to.id)!;
    const hot = fiber === lit || [fiber.from, fiber.to].some(node => hover === 'lens:' + node.id);
    const primary = lit ? fiber === lit : i === 0;
    return { fiber, a, b, hot, primary };
  });
  for (const { a, b, hot, primary } of [...links].sort((a, b) => Number(a.primary) - Number(b.primary))) {
    cable(ctx, a, b, hot, primary);
  }
  for (const { p, amber, node, rise } of [...stations].sort((a,b) => a.p.depth - b.p.depth)) {
    optic(frame, p, amber, node.id === pin, rise, tilt);
  }

  // Reserve the two main names first. Hover never moves a neighbouring
  // target out from under a pointer. Smaller plates only use vacant space.
  for (const { node, p, amber, active } of stations) {
    const major = node === lenses[0] || node === lenses[1];
    ctx.font = `600 ${major ? width >= 800 ? 17 : 14 : 13}px system-ui, sans-serif`;
    const name = displayName(node);
    const title = lensTitle(node, lenses);
    const limit = Math.min(major ? 222 : 148, width * (portrait ? .55 : .24));
    const suffix = title.slice(name.length);
    const label = suffix && ctx.measureText(suffix).width < limit * .65
      ? fit(ctx, name, limit - ctx.measureText(suffix).width) + suffix
      : fit(ctx, title, limit, title !== name);
    const bw = Math.ceil(ctx.measureText(label).width) + 20;
    const bh = major ? 29 : 24;
    const t = Math.max(19, p.r);
    let bounds = { x: p.x - t, y: p.y - t, w: 2 * t, h: 2 * t };
    if (major || (width > 600 && lenses.indexOf(node) < 6) || active) {
      const left = Math.max(3, Math.min(width - bw - 3, p.x - bw / 2));
      for (const sign of portrait && amber ? [-1,1] : [1,-1]) {
        const top = p.y + sign * (p.r * 1.2 * tilt + 6) - (sign < 0 ? bh : 0);
        const box = { x: left, y: top, w: bw, h: bh };
        if (top < 3 || top + bh > height - 3 || !clear(box, occupied)) continue;
        occupied.push(box);
        plaque(ctx, box, label, amber, active);
        if (amber) primaryLabelPlaced = true;
        const minX = Math.min(bounds.x, left);
        const minY = Math.min(bounds.y, top);
        bounds = { x: minX, y: minY, w: Math.max(bounds.x + bounds.w, left + bw) - minX,
          h: Math.max(bounds.y + bounds.h, top + bh) - minY };
        break;
      }
    }
    hit('lens:' + node.id, `${displayName(node)} · ${node.kind} · ${editorLocation(node) ?? node.id}`,
      bounds.x, bounds.y, bounds.w, bounds.h);
  }
  for (const { a, b, fiber, hot, primary } of links) {
    const first = fiber.sites[0]!;
    const both = fiber.sites.some(e => e.source === fiber.to.id);
    const vertical = Math.abs(b.y - a.y) > Math.abs(b.x - a.x);
    const direction = vertical ? (both ? '↕' : b.y >= a.y ? '↓' : '↑')
      : (both ? '↔' : b.x >= a.x ? '→' : '←');
    const text = fiber.sites.length > 1 ? `${fiber.sites.length} links` : first.kind;
    ctx.font = '600 12px system-ui, sans-serif';
    const name = fit(ctx, text, 98);
    const full = Math.ceil(ctx.measureText(name).width) + 38;
    // Walk along the actual cubic when the centre lies beneath another
    // lens. Keep the splice stationary as its label unfolds on focus.
    for (const t of [.5, .34, .66, .23, .77]) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.max(1, Math.hypot(dx, dy));
      const along = 3 * (1 - t) * t * (.42 + .16 * t) + t ** 3;
      const across = -3 * t * (1 - t) * (1 - 2 * t) * Math.min(.26, 65 / length);
      const cx = a.x + along * dx - across * dy;
      const cy = a.y + along * dy + across * dx;
      const mark = { x: cx - 14, y: cy - 12, w: 28, h: 24 };
      if (!clear(mark, occupied)) continue;
      const label = { x: cx - full / 2, y: cy - 12, w: full, h: 24 };
      const box = (primary || hot) && clear(label, occupied) ? label : mark;
      const size = box.w;
      occupied.push(box);
      if (size === full) {
        plaque(ctx, box, name + ' ' + direction, primary, hot);
      } else {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
        ctx.fillStyle = primary ? '#ffdaa1' : '#b8fffa';
        ctx.strokeStyle = '#101d27';
        ctx.lineWidth = 2;
        for (let n = 0; n < (both ? 2 : 1); n++) {
          ctx.beginPath();
          ctx.moveTo(9, 0);
          ctx.lineTo(both ? 0 : -5, -7);
          ctx.lineTo(both ? 0 : -5, 7);
          ctx.closePath();
          ctx.stroke();
          ctx.fill();
          ctx.rotate(Math.PI);
        }
        ctx.restore();
      }
      hit(fiber.id, `${displayName(fiber.from)} · ${text} · ${displayName(fiber.to)}`,
        box.x, box.y - 4, size, 32);
      break;
    }
  }

  const subject = stations.find(s => hover === 'lens:' + s.node.id);
  if (!primaryLabelPlaced && !subject && !hotRoute && stations[0] && width < 600 && camera.zoom === 1) {
    const { node } = stations[0];
    ctx.font = '600 14px system-ui, sans-serif';
    const name = fit(ctx, displayName(node), width - 46);
    const w = Math.ceil(ctx.measureText(name).width) + 22;
    plaque(ctx, { x: (width - w) / 2, y: 4, w, h: 26 }, name, true, false);
  }
  if (subject) {
    const { node } = subject;
    ctx.font = '500 13px system-ui, sans-serif';
    const label = fit(ctx, `${displayName(node)} · ${editorLocation(node) ?? node.kind}`, width - 42, true);
    const line = Math.ceil(ctx.measureText(label).width) + 22;
    plaque(ctx, { x: (width - line)/2, y: subject.p.y > height * .7 ? 6 : height - 34,
      w: line, h: 28 }, label, false, true);
  }
}
