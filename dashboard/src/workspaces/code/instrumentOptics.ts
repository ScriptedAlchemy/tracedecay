import type { SceneFrame } from '../../viz/scene/Stage';

type Paint = string | CanvasGradient;
type Context = CanvasRenderingContext2D;
export interface Point { x: number; y: number }
export interface Mount extends Point { r: number; depth: number; lift: number }
export type Project = (x: number, y: number, z?: number) => Point;

const turn = Math.PI * 2;
const steel = ['#102536', '#6e8fa1', '#e1f6ff', '#618696', '#243950', '#7795ac', '#17283d'];
const brass = ['#412619', '#b87536', '#fff0bb', '#b36c2e', '#5b321c', '#efbb70', '#51351f'];

function finish(gradient: CanvasGradient, stops: string[]) {
  stops.forEach((color, i) => gradient.addColorStop(i / (stops.length - 1), color));
  return gradient;
}

function surface(ctx: Context, color: Paint, rim?: Paint, weight = 1) {
  ctx.fillStyle = color;
  ctx.fill();
  if (rim) {
    ctx.strokeStyle = rim;
    ctx.lineWidth = weight;
    ctx.stroke();
  }
}

function disc(ctx: Context, radius: number, color: Paint, rim?: Paint, weight = 1) {
  ctx.beginPath();
  ctx.arc(0, 0, radius, 0, turn);
  surface(ctx, color, rim, weight);
}

function octagon(ctx: Context, radius: number, color: Paint, rim?: Paint) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = turn * (i + .5) / 8;
    ctx.lineTo(radius * Math.cos(a), radius * Math.sin(a));
  }
  ctx.closePath();
  surface(ctx, color, rim);
}

export function chassis({ ctx, width, height, light, sprite }: SceneFrame, project: Project) {
  const extent = Math.max(width, height);
  const field = finish(ctx.createRadialGradient(width * .46, height * .4, 0, width * .46, height * .4, extent * .67),
    light ? ['#5a7487', '#182e3d', '#08131e'] : ['#182e3e', '#071119', '#020609']);
  ctx.fillStyle = field;
  ctx.fillRect(0, 0, width, height);
  const metal = finish(ctx.createLinearGradient(0, 0, width, height * .2), steel);
  const trim = finish(ctx.createLinearGradient(0, 0, width, height), brass);
  const plate = finish(ctx.createRadialGradient(width * .62, height * .23, 0, width * .62, height * .23, extent * .66),
    ['#29435a', '#162e42', '#0d1c2c', '#08121e']);
  const corners = [[-.91,-1],[.91,-1],[1,-.9],[1,.9],[.91,1],[-.91,1],[-1,.9],[-1,-.9]] as const;
  const shell = (size: number, z: number, paint: Paint, rim: Paint, weight: number) => {
    ctx.beginPath();
    for (const [u,v] of corners) {
      const p = project(size * u, size * v, z);
      ctx.lineTo(p.x, p.y);
    }
    ctx.closePath();
    surface(ctx, paint, rim, weight);
  };
  ctx.save();
  ctx.shadowColor = '#000e';
  ctx.shadowBlur = 26;
  ctx.shadowOffsetY = 20;
  shell(1, -24, '#050d16', '#020608', 4);
  ctx.restore();
  shell(1, -18, '#0b1722', metal, 1);
  shell(1, -12, '#142233', '#030913', 4);
  shell(1, -8, '#172837', trim, 1.6);
  shell(1, 0, '#21384d', metal, 1.5);
  shell(.987, 0, '#0b1826', '#040c16', 1);
  shell(.97, 0, plate, metal, 1);
  shell(.94, 0, plate, '#02091699', 1);
  // Paired engraved scales and recessed fasteners follow the same projected
  // deck as the carriers, including the perspective change during a drag.
  for (const side of [-1, 1]) {
    ctx.beginPath();
    for (let i = -54; i <= 54; i++) {
      const p = project(i / 65, .931 * side);
      const q = project(i / 65, (i % 5 ? .917 : .901) * side);
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
    }
    ctx.strokeStyle = '#9bbad066';
    ctx.lineWidth = 1;
    ctx.stroke();
    for (const sign of [-1, 1]) {
      const p = project(sign * .898, side * .892);
      const r = Math.min(width, height) * .024;
      ctx.save();
      ctx.translate(p.x, p.y);
      octagon(ctx, r * 1.45, '#05101d', '#39536c');
      octagon(ctx, r, trim, '#130e0a');
      disc(ctx, .48 * r, '#475b6b', '#cedad7');
      ctx.rotate(.71 * sign);
      ctx.fillStyle = '#08141c';
      ctx.fillRect(-r * .38, -1, r * .76, 2);
      ctx.restore();
      sprite('stud', p.x, p.y, r * 1.8);
      const start = project(.51 * sign, side * .958);
      const end = project(.8 * sign, side * .958);
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(end.x, end.y);
      ctx.lineWidth = 2;
      ctx.strokeStyle = trim;
      ctx.stroke();
    }
  }
}

/** A machined carrier at deck height, a turned barrel, then the elevated
 * aperture. The cast light and foot stay planted while the glass lifts. */
export function optic({ ctx, sprite }: SceneFrame, p: Mount, amber: boolean, pinned: boolean, active: number, tilt: number) {
  const { x, y, r, lift } = p;
  const rim = amber ? '#ffbd67' : '#7cfdfa';
  const white = amber ? '#fff6d6' : '#e1ffff';
  const metal = amber ? brass : steel;
  ctx.save();
  ctx.translate(x, y + lift);
  ctx.scale(r / 50, r * tilt / 50);
  const bezel = finish(ctx.createLinearGradient(-48, -17, 49, 8), metal);
  const glow = finish(ctx.createRadialGradient(0, 0, 12, 0, 0, 92), [rim + '88', rim + '21', rim + '00']);
  disc(ctx, 92, glow);
  ctx.save();
  ctx.shadowColor = '#000c';
  ctx.shadowBlur = r * .21;
  ctx.shadowOffsetY = r * .24;
  ctx.shadowOffsetX = -r * .09;
  octagon(ctx, 58, '#050b11', '#03070a');
  ctx.restore();
  ctx.translate(0, -3);
  octagon(ctx, 57, '#122334', '#668092');
  octagon(ctx, 54, '#0a1522', '#030a13');
  disc(ctx, 48, bezel, '#030a14', 2);
  const height = lift / (r * tilt / 50) - 3;
  ctx.fillStyle = bezel;
  ctx.fillRect(-48, -height, 96, height);
  ctx.translate(0, -height);
  ctx.save();
  ctx.translate(0, 3.5);
  disc(ctx, 48, '#07121b', bezel, 1.2);
  ctx.restore();
  disc(ctx, 48, bezel, '#162332');
  disc(ctx, 45, bezel, '#ffffff66', .8);
  disc(ctx, 39, '#051019', '#030810', 2);
  const glass = finish(ctx.createRadialGradient(6, -5, 1, 0, 0, 38),
    amber ? ['#ffe7a8', '#f78c33', '#70331c', '#1b0e05', '#fd9e48']
      : ['#b2ffff', '#16cec6', '#085968', '#02151e', '#5eeee4']);
  disc(ctx, 36.4, glass, rim, 1.4);
  sprite('lens', 0, 0, 106);
  if (amber) {
    ctx.save();
    ctx.globalCompositeOperation = 'color';
    disc(ctx, 35, '#ff972b');
    ctx.restore();
  }
  const iris = 15 + active * 4;
  disc(ctx, iris + 2, '#060d17', rim, 1);
  disc(ctx, iris, rim, '#000c');
  disc(ctx, iris - 3, rim, '#12263499', .9);
  disc(ctx, iris * .5, white, '#01121d', 1.8);
  ctx.beginPath();
  ctx.ellipse(21, 17, 8, 1.8, -.37, 0, turn);
  surface(ctx, white);
  if (active > .01 || pinned) {
    ctx.strokeStyle = pinned ? '#77ffef' : white;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.arc(0, 0, 59, 0, turn);
    ctx.stroke();
  }
  ctx.restore();
}
