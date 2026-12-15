import type { SceneFrame } from '../../viz/scene/Stage';

type Context = CanvasRenderingContext2D;

const steel = ['#060e17', '#405968', '#8da8b4', '#3b5360', '#12242f', '#071018', '#506575'];
const brass = ['#331d11', '#a76a35', '#ffdf9a', '#cc8d47', '#714220', '#432412', '#b18148'];

function shaft(ctx: Context, x: number, y: number, w: number, h: number, metal: string[], vertical = false) {
  const surface = ctx.createLinearGradient(x, y, vertical ? x + w : x, vertical ? y : y + h);
  metal.forEach((color, i) => surface.addColorStop(i / (metal.length - 1), color));
  ctx.fillStyle = surface;
  ctx.fillRect(x, y, w, h);
}

/** The side rollers occupy the existing camera margins. The reed runs
 * between the two guide shafts, with the ruler cut into the lower beam. */
export function loomBed(frame: SceneFrame, left: number, bottom: number, hand: number | null) {
  const { width, height, ctx, light, sprite } = frame;
  const right = width - left;
  const top = 8;
  const field = ctx.createRadialGradient(width * .45, height * .43, 0, width * .45, height * .43, Math.max(width * .6, height * .72));
  field.addColorStop(0, light ? '#244555' : '#1b3646');
  field.addColorStop(.55, '#101e29');
  field.addColorStop(1, '#050b10');
  ctx.fillStyle = field;
  ctx.fillRect(0, 0, width, height);
  const reed = ctx.createLinearGradient(0, top, 0, bottom);
  reed.addColorStop(0, '#8faaba55');
  reed.addColorStop(.2, '#8cb0d118');
  reed.addColorStop(.78, '#edac5f12');
  reed.addColorStop(1, '#ffc48150');
  for (let x = left; x < right; x += 7) {
    ctx.fillStyle = '#02070d55';
    ctx.fillRect(x, top, 2, bottom - top);
    ctx.fillStyle = reed;
    ctx.fillRect(x + 2, top, 1, bottom - top);
  }
  ctx.fillStyle = '#09151e';
  ctx.fillRect(0, bottom, width, height - bottom);
  shaft(ctx, 0, height - 14, width, 3, steel);
  for (const y of [top, bottom]) {
    ctx.fillStyle = '#01060abf';
    ctx.fillRect(0, y - 6, width, 16);
    shaft(ctx, 0, y - 6, width, 12, steel);
    shaft(ctx, 0, y - 1, width, 4, brass);
  }
  for (const x of [left / 2, right + left / 2]) {
    const radius = left * .36;
    shaft(ctx, x - radius, top, radius * 2, bottom - top, steel, true);
    ctx.fillStyle = '#05101a66';
    for (let y = top; y < bottom; y += 4) ctx.fillRect(x - radius, y, radius * 2, 1);
    for (const y of [top + 13, bottom - 18]) {
      shaft(ctx, x - radius - 2, y, radius * 2 + 4, 6, brass, true);
    }
    for (const y of [Math.max(top + 5, left / 2), bottom]) {
      sprite('gear', x, y, left);
      sprite('disc', x, y, left * .58);
    }
  }

  // Both bearings use the event projection directly. Easing a second time
  // would put the wire behind the selected bead while seeking or panning.
  if (hand == null || hand < left || hand > right) return;
  ctx.fillStyle = '#ffe0a31a';
  ctx.fillRect(hand - 4, top, 8, bottom - top);
  ctx.fillStyle = '#ffcf82cf';
  ctx.fillRect(hand - .75, top, 1.5, bottom - top);
  const grip = Math.min(30, left);
  for (const y of [top, bottom]) {
    shaft(ctx, hand - grip / 2, y - 7, grip, 14, brass);
    sprite('socket', hand, y, 19);
    sprite('stud', hand, y, 11);
  }
}
