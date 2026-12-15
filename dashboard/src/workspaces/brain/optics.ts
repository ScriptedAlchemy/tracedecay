import type { SceneFrame } from '../../viz/scene/Stage';
import type { SceneBody } from '../../viz/graph/fieldRenderers/scene';

type Context = CanvasRenderingContext2D;
const turn = Math.PI * 2;
const mono = '"IBM Plex Mono", monospace';

function glow(ctx: Context, x: number, y: number, radius: number, color: string) {
  const wash = ctx.createRadialGradient(x, y, 0, x, y, radius);
  wash.addColorStop(0, color);
  wash.addColorStop(1, color.slice(0, 7) + '00');
  ctx.fillStyle = wash;
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);
}

export function enamel({ ctx, width, height, light }: SceneFrame) {
  ctx.fillStyle = '#03090f';
  ctx.fillRect(0, 0, width, height);
  const size = Math.max(width, height);
  glow(ctx, width * 0.41, height * 0.67, size * 0.65, light ? '#254456' : '#173143');
  glow(ctx, width * 0.75, height * 0.4, size * 0.38, '#22305254');
  ctx.save();
  ctx.translate(width / 2, height * 0.78);
  ctx.scale(1, 0.39);
  for (const r of [0.41, 0.42, 0.72, 1.12]) {
    ctx.beginPath();
    ctx.arc(0, 0, r * size, 0, turn);
    ctx.strokeStyle = '#75cde519';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.restore();
}

// A stable bundle of light guides, not event marks. Sample the same filaments
// at each distance so a focus move resolves texture instead of reseeding it.
function filaments(ctx: Context, id: string, color: string, radius: number, focus: number) {
  let seed = 1;
  for (const ch of id) seed = (Math.imul(31, seed) + ch.charCodeAt(0)) | 0;
  const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
  ctx.save();
  ctx.scale(radius, radius);
  ctx.globalCompositeOperation = 'lighter';
  const top = -1.03 - focus * 0.07;
  glow(ctx, 0, top, 1.18, color + '34');
  glow(ctx, 0, -0.38, 0.5, color + '23');
  const opacity = ctx.globalAlpha;
  const count = Math.min(190, Math.round(radius * 1.1));
  for (let i = 0; i < count; i++) {
    const angle = i * 2.39996;
    const depth = Math.sin(angle);
    const reach = 0.32 + 0.59 * random();
    const x = Math.cos(angle) * reach;
    const y = top + depth * reach * 0.79 - random() * 0.16;
    const foot = Math.cos(angle + 0.58) * (0.08 + 0.29 * random());
    const sway = (random() - 0.5) * 0.19;
    ctx.globalAlpha = opacity * (0.11 + 0.3 * random());
    ctx.strokeStyle = i % 5 ? color : '#ddfffc';
    ctx.lineWidth = (0.45 + random() * 0.85) / radius;
    ctx.beginPath();
    ctx.moveTo(foot, depth * 0.089);
    ctx.bezierCurveTo(sway, -0.28, foot * 0.16, -0.69, x * 0.38, top + 0.17);
    ctx.quadraticCurveTo(x * 0.77, top + 0.06, x, y);
    ctx.stroke();
    ctx.fillStyle = i % 4 ? color : '#ecffff';
    ctx.beginPath();
    ctx.arc(x, y, (0.45 + random() * 1.4) / radius, 0, turn);
    ctx.fill();
    if (i % 6 === 0) glow(ctx, x, y, 0.067, color + 'b0');
  }
  // Keep the grain independent of the strand count as magnification changes.
  seed = id.length ^ 0x762b421;
  const grain = Math.min(3600, Math.floor(radius * 14));
  for (let i = 0; i < grain; i++) {
    const angle = random() * turn;
    const r = Math.pow(random(), 1.4);
    const x = r * Math.cos(angle);
    const y = top + 0.83 * r * Math.sin(angle);
    const dot = (0.52 + random() ** 4 * 2.1) / radius;
    ctx.fillStyle = i % 3 ? color : '#cdfafa';
    ctx.globalAlpha = opacity * (0.13 + random() * 0.82) * (1 - 0.65 * r);
    ctx.fillRect(x, y, dot, dot);
  }
  ctx.globalAlpha = opacity;
  glow(ctx, 0, top, 0.48, color + '80');
  glow(ctx, 0, top, 0.19, color);
  glow(ctx, 0, top, 0.085, '#f3ffff');
  glow(ctx, 0, 0, 0.28, color + 'bf');
  ctx.restore();
}

export function lens(frame: SceneFrame, body: SceneBody, r: number, focus: number, heat: number) {
  const { ctx, sprite } = frame;
  const tone = body.kind === 'worktree' ? '#af9eff' : '#53e6ed';
  const color = heat > 0.15 ? '#ffaf54' : tone;
  const project = body.units !== null;
  ctx.save();
  ctx.scale(1, project ? 0.425 : 0.72);
  glow(ctx, 0, r * 0.5, r * 1.4, '#000408');
  glow(ctx, 0, 0, r * 1.3, color + '50');
  const rim = r * 0.7;
  ctx.beginPath();
  ctx.arc(0, r * 0.12, rim, 0, turn);
  ctx.fillStyle = '#070d15';
  ctx.fill();
  if (r > 32) sprite('socket', 0, r * 0.17, 1.56 * r);
  const dataType = /^(struct|class|interface|type|enum)$/.test(body.kind);
  const usage = body.kind.endsWith('_usage');
  if (project || (!dataType && !usage)) {
    sprite('lens', 0, 0, 1.42 * r);
  } else {
    sprite('socket', 0, 0, r * 1.42);
    sprite(dataType ? 'prism' : 'crystal', 0, -r * 0.09, r * (dataType ? 1.15 : 0.89));
  }
  function ring(radius: number, start: number, end: number, width: number, stroke: string) {
    ctx.beginPath();
    ctx.arc(0, 0, radius, start, end);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = width;
    ctx.stroke();
  }
  if (body.units && body.mass) {
    const split = turn * body.units.stores / body.mass;
    const start = -turn / 4;
    if (split) ring(rim, start, start + split, r * 0.035, '#cfabfa');
    if (split < turn) ring(rim, start + split, start + turn, r * 0.035, '#87ecdf');
  }
  if (focus) ring(r * 0.8, 0, turn, 3, 'rgba(129,255,240,' + focus + ')');
  if (heat > 0) {
    ctx.save();
    ctx.globalAlpha *= Math.sqrt(heat);
    glow(ctx, 0, 0, r, '#ff970084');
    ring(rim * 0.88, 0, turn, Math.max(2, r * 0.045), '#ffc36f');
    ctx.restore();
  }
  if (r > 65) {
    ctx.strokeStyle = '#aadae496';
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    for (let i = 0; i < 120; i++) {
      const angle = turn * i / 120;
      const x = Math.cos(angle), y = Math.sin(angle);
      const length = i % 5 ? 0.033 : 0.078;
      ctx.moveTo(r * 0.82 * x, r * 0.82 * y);
      ctx.lineTo(r * (0.82 + length) * x, r * (0.82 + length) * y);
    }
    ctx.stroke();
  }
  ctx.restore();
  if (project) {
    ctx.save();
    ctx.globalAlpha *= 0.54 + 0.46 * (body.vitality ?? 0);
    filaments(ctx, body.id, color, r, focus);
    ctx.restore();
  } else glow(ctx, 0, 0, r * 0.27, '#96ffff90');
}

export function engraving(ctx: Context, text: string, width: number, size: number, y: number, primary: boolean, color?: string) {
  ctx.font = primary ? '600 ' + size + 'px "Archivo Variable", system-ui, sans-serif' : size + 'px ' + mono;
  ctx.fillStyle = color ?? (primary ? '#ebfaff' : '#a6d7dc');
  let label = text;
  if (ctx.measureText(text).width > width) {
    let low = 0, high = text.length;
    while (high - low > 1) {
      const end = Math.floor((low + high) / 2);
      if (ctx.measureText(text.slice(0, end) + '…').width > width) high = end;
      else low = end;
    }
    label = text.slice(0, low) + '…';
  }
  ctx.shadowColor = '#020a13';
  ctx.shadowBlur = 5;
  ctx.fillText(label, 0, y);
  ctx.shadowBlur = 0;
}
