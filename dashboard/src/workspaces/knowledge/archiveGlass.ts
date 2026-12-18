import type { SceneFrame } from '../../viz/scene/Stage';
import type { ArchiveLayer } from './archive.ts';

type Context = CanvasRenderingContext2D;

function sheen(ctx: Context, x: number, y: number, w: number, h: number, ...colors: string[]) {
  const gradient = ctx.createLinearGradient(x, y, x + w, y + h);
  colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
  return gradient;
}

function face(ctx: Context, points: number[], color: string | CanvasGradient, edge?: string) {
  ctx.beginPath();
  ctx.moveTo(points[0]!, points[1]!);
  for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i]!, points[i + 1]!);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  if (edge) {
    ctx.strokeStyle = edge;
    ctx.stroke();
  }
}

function fit(ctx: Context, text: string, available: number) {
  const words = text.slice(0, 250).replace(/\s+/g, ' ');
  if (text.length <= 250 && ctx.measureText(words).width <= available) return words;
  const chars = Array.from(words);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= available) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join('') + '…';
}

const glass = {
  glass: ['#82ffec', '#166c7b', '#0a3045'],
  amber: ['#ffcf86', '#a36128', '#442b23'],
  violet: ['#d9b2ff', '#754698', '#302451'],
} as const;

// Coordinates relative to the upper-left corner of the exposed front edge.
// Each sheet has the same vanishing direction, including the engraved optics.
function sheet(frame: SceneFrame, layer: ArchiveLayer, w: number, h: number, depth: number,
  skew: number, lift: number, top: boolean) {
  const { ctx } = frame;
  const [rim, tint, core] = glass[layer.tone];
  const cut = Math.min(11, w * 0.03);
  const back = -depth;
  const far = w + skew;
  ctx.save();
  ctx.shadowColor = '#01070ede';
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 12;
  face(ctx, [0, 0, skew, back, far, back, w, h, cut, h, 0, h-cut], '#05121a');
  ctx.restore();
  face(ctx, [w-cut, 0, far-cut, back, far, back+cut, far, back+h-cut, w, h-cut, w-cut, h],
    sheen(ctx, w, 0, skew, 0, core, tint, '#0c1a2c', tint, core), rim+'88');
  face(ctx, [w, 1, far, back+cut, far, back+cut+2, w, 4], rim+'bb');
  face(ctx, [w, h-9, far, back+h-12, far, back+h-9, w, h-7], rim+'66');

  face(ctx, [0, 0, skew, back+cut, skew+cut, back, far-cut, back, far, back+cut, w, 0],
    sheen(ctx, 0, 0, w, depth, tint, core, '#163443', tint, '#091922'), rim+'a0');
  if (top) {
    ctx.save();
    ctx.transform(1, 0, -skew / depth, 1, 0, 0);
    face(ctx, [cut, -4, 2*cut, back+6, w-cut, back+6, w-cut, -4],
      sheen(ctx, 0, 0, 0, back, core, '#102932', '#2f5764', core), rim+'70');
    const center = w/2;
    const cy = back/2;
    const radius = Math.min(w * 0.31, depth * 0.94);
    ctx.save();
    ctx.translate(center, cy);
    ctx.scale(1, 0.45);
    for (const scale of [1, 0.93, 0.72, 0.64, 0.5]) {
      ctx.beginPath();
      ctx.arc(0, 0, radius * scale, 0, Math.PI * 2);
      ctx.fillStyle = scale === 1 ? '#07131ccc' : core+'66';
      ctx.fill();
      ctx.strokeStyle = sheen(ctx, -radius, 0, 2*radius, 0, '#5b4230', '#ffe7b3', '#826442', rim, '#2e4549');
      ctx.lineWidth = scale === 0.72 ? 4 : 1.5;
      ctx.stroke();
    }
    for (let i = 0; i < 72; i++) {
      ctx.rotate(Math.PI/36);
      ctx.fillStyle = i%6 === 0 ? '#ffdea1' : '#adc3c789';
      ctx.fillRect(radius * 0.79, 0, radius * (i%6 === 0 ? 0.11 : 0.06), 1.4);
    }
    ctx.restore();
    // Reflected window light on the polished face.
    face(ctx, [w*.08,-4,w*.23,back+6,w*.36,back+6,w*.21,-4], '#d0fffe12');
    face(ctx, [w*.24,-4,w*.39,back+6,w*.4,back+6,w*.25,-4], '#e0ffff38');
    for (const side of [0.09, 0.91]) {
      for (const end of [0.2, 0.8]) frame.sprite('stud', side*w, back*end, Math.min(22, w*.065));
    }
    ctx.restore();
    const opticalX = center + skew/2;
    const glow = ctx.createRadialGradient(opticalX, cy, 0, opticalX, cy, radius*.8);
    glow.addColorStop(0, rim+'aa');
    glow.addColorStop(1, rim+'00');
    ctx.fillStyle = glow;
    ctx.fillRect(opticalX-radius, cy-radius, radius*2, radius*2);
    frame.sprite('crystal', opticalX, cy - depth*.12, Math.min(w*.43, depth*1.42), lift*.06);
  }

  face(ctx, [0, 0, w, 0, w, h-cut, w-cut, h, cut, h, 0, h-cut],
    sheen(ctx, 0, 0, 0, h, tint, core, '#071923', core, tint), rim+'ac');
  ctx.fillStyle = sheen(ctx, 0, 0, w, 0, rim+'66', '#02182378', '#071524a8', '#0716227d', rim+'44');
  ctx.fillRect(2, 2, w-4, h-8);
  ctx.fillStyle = sheen(ctx, 0, 0, w, 0, tint, '#edffff', rim, tint, rim);
  ctx.fillRect(1, 0, w-2, 1.6+lift);
  ctx.fillStyle = rim+'95';
  ctx.fillRect(cut, h-4, w-cut*2, 1);
  if (lift > 0.01) {
    ctx.fillStyle = `rgba(165,255,239,${lift*.13})`;
    ctx.fillRect(2, 2, w-4, h-8);
    ctx.strokeStyle = '#bcfff5';
    ctx.strokeRect(3, 3, w-6, h-8);
  }
  const grip = Math.min(26, w*.065);
  for (const x of [0, w-grip]) {
    ctx.fillStyle = sheen(ctx, x, 0, grip, 0, '#382519', '#ca995f', '#ffedbe', '#b7834b', '#634028', '#d7a973');
    ctx.fillRect(x, 1, grip, h-cut);
    ctx.fillStyle = '#3e2a1dc9';
    for (let i = 4; i < h-cut-2; i+=3) ctx.fillRect(x+2, i, grip-4, 1);
    frame.sprite('stud', x+grip/2, h/2-2, grip*1.12);
  }
  const left = grip + Math.min(18, w*.04);
  const usable = w-left*2;
  const stacked = w < 440 || !layer.marks;
  ctx.textBaseline = 'middle';
  const font = Math.min(w < 400 ? 14 : 17, h*.32);
  ctx.font = `600 ${font}px system-ui, sans-serif`;
  ctx.fillStyle = '#f0fffc';
  ctx.fillText(fit(ctx, layer.title, stacked ? usable : usable*.6), left, stacked ? h*.33 : h*.49);
  ctx.font = `500 ${Math.min(13, h*.25)}px system-ui, sans-serif`;
  ctx.fillStyle = rim;
  ctx.textAlign = stacked ? 'left' : 'right';
  ctx.fillText(fit(ctx, layer.note, stacked ? usable : usable*.38), stacked ? left : w-left, stacked ? h*.7 : h*.49);
  ctx.textAlign = 'left';
  if (layer.marks) {
    const step = Math.min(6, usable / layer.marks);
    for (let i = 0; i < layer.marks; i++) ctx.fillRect(left+i*step, h-6, step*.55, 3);
  }
}

export function drawArchive(frame: SceneFrame, layers: ArchiveLayer[], depth: number, start: number, drag: number) {
  const { width, height, ctx, ease } = frame;
  if (!layers.length || width < 100) return;
  ctx.save();
  const ground = ctx.createRadialGradient(width*.48, height*.34, 0, width*.5, height*.45, Math.max(width*.65, height*.8));
  ground.addColorStop(0, frame.light ? '#b1cbcf' : '#284756');
  ground.addColorStop(1, frame.light ? '#708995' : '#040c14');
  ctx.fillStyle = ground;
  ctx.fillRect(0, 0, width, height);
  const pitch = Math.min(76, (height-140)/layers.length);
  const edge = Math.max(40, Math.min(57, pitch-9));
  const surface = Math.min(204, (height-pitch*layers.length-20)*.68, width*.33);
  const tilt = ease('angle', Math.tanh(drag / 90), 170);
  const skew = Math.min(surface*.87, width*.115) * (1 + tilt*.48);
  const w = Math.min(width*.79, height*1.65, 980);
  const x = (width - w - skew)/2;
  const y = (height + surface - pitch*layers.length)/2 + 5;
  const opened = ease('archive-depth', depth, 220);
  const offset = ease('archive-offset', start, 190);
  const spread = Math.min(1, Math.abs(opened-depth) + Math.abs(offset-start)*.24);

  // Two recessed rails run behind the cassette and catch the rim light.
  for (const rail of [x+w*.12, x+w*.88+skew*.5]) {
    ctx.fillStyle = sheen(ctx, rail-9, 0, 18, 0, '#5a7078', '#0e1a27', '#010911', '#39515e', '#83999a');
    ctx.fillRect(rail-9, 0, 18, height);
    for (let i = 4; i < height; i+=8) {
      ctx.fillStyle = i%40 === 4 ? '#d0a869' : '#426473';
      ctx.fillRect(rail-4, i, 8, 1);
    }
  }
  const hits: Array<Parameters<SceneFrame['hit']>> = [];
  for (let i = layers.length-1; i >= 0; i--) {
    const layer = layers[i]!;
    const lift = ease('lift:'+layer.id, frame.hover === layer.id ? 1 : 0, 110);
    const stagger = (i-(layers.length-1)/2) * Math.min(6, width*.04/layers.length);
    const left = x + stagger - lift*Math.min(width*.02, 14) + Math.sin(opened*2 + i)*spread*width*.023;
    const top = y + i*pitch - lift*3 - spread*i*pitch*.28;
    ctx.save();
    ctx.translate(left, top);
    sheet(frame, layer, w, edge, surface, skew, lift, i === 0);
    ctx.restore();
    const exposed = i === 0 ? surface : 0;
    hits.unshift([layer.id, `${layer.title} · ${layer.note}`, left, top-exposed, w+skew*.5, edge+exposed+4]);
  }
  for (const hit of hits) frame.hit(...hit);
  ctx.restore();
}
