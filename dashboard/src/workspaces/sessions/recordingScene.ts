import type { SceneFrame } from '../../viz/scene/Stage.tsx';

const tau = Math.PI * 2;

/** The ruler and the native range above it share the same inset and end stops. */
export function drawRecording(
  frame: SceneFrame,
  levels: readonly (number | null)[],
  index: number,
) {
  const { ctx, width: w, height: h, ease, sprite, hover, hit } = frame;
  const head = ease('head', index, 230);
  const last = levels.length - 1;
  const fraction = last > 0 ? head / last : 0;
  const center = w / 2;
  const rail = h * 0.76;
  const r = Math.min(rail * 0.429, w * 0.202);
  const y = rail * 0.463;
  const separation = Math.min(w * 0.258, r * 1.51);
  const rollerY = y + r * 0.90;
  const rollerOffset = separation - r * 0.51;

  function circle(x: number, y: number, radius: number, fill: string | CanvasGradient) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, tau);
    ctx.fillStyle = fill;
    ctx.fill();
  }

  function radial(x: number, y: number, radius: number, colors: string[]) {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
    return gradient;
  }

  function brushed(top: number, size: number, colors: string[]) {
    const gradient = ctx.createLinearGradient(0, top, 0, top + size);
    colors.forEach((color, i) => gradient.addColorStop(i / (colors.length - 1), color));
    return gradient;
  }

  const silver = ['#e2f3fa', '#41627b', '#172530', '#070e18', '#7798a4'];
  const brass = ['#fff4c5', '#b4773c', '#61341b', '#ffcf80', '#724a2a'];
  ctx.save();
  const guide = r * 0.125;
  const tapeY = rollerY + guide;
  for (const direction of [-1, 1]) {
    const x = center + direction * separation;
    const id = direction < 0 ? 'previous' : 'next';
    const canJog = direction < 0 ? index > 0 : index < last;
    const raised = ease(id, canJog && hover === id ? 1 : 0, 70);
    const radius = r * (1 + raised * 0.025);
    const wound = direction < 0 ? 1 - fraction : fraction;
    // Winding area grows with tape length. The fuller reel turns more slowly.
    const roll = Math.sqrt(0.16 + 0.64 * wound);
    const angle = direction * (roll - (direction < 0 ? Math.sqrt(0.8) : 0.4)) * last * 1.55;
    circle(x, y + r * 0.13, r * 1.27, radial(x, y + r * 0.13, r * 1.27,
      ['#000', '#000', '#000d', '#0000']));
    circle(x, y, radius * 1.04, brushed(y - r, 2 * r, silver));
    circle(x, y, radius * 1.02, '#03090e');
    if (raised > 0) {
      ctx.save();
      ctx.globalAlpha = raised;
      ctx.shadowColor = '#39eadc';
      ctx.shadowBlur = 18;
      circle(x, y, radius, '#7ff8e5');
      ctx.restore();
    }
    circle(x, y, radius * 0.98, radial(x, y, radius, ['#081219', '#071014', '#29404d']));
    const tapeRadius = radius * roll;
    circle(x, y, tapeRadius, brushed(y - r, r * 2, ['#815135', '#d2985b', '#553925', '#966443']));
    ctx.strokeStyle = '#0e0709a3';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = tapeRadius; i > r * 0.34; i -= 2.8) {
      ctx.moveTo(x + i, y);
      ctx.arc(x, y, i, 0, tau);
    }
    ctx.stroke();
    // The visible tape follows the common external tangent of the roll and guide.
    const dx = separation - rollerOffset;
    const dy = rollerY - y;
    const tangent = Math.atan2(dy, dx) + Math.acos((tapeRadius - guide) / Math.hypot(dx, dy));
    ctx.beginPath();
    ctx.moveTo(x - direction * Math.cos(tangent) * tapeRadius, y + Math.sin(tangent) * tapeRadius);
    ctx.lineTo(center + direction * (rollerOffset - Math.cos(tangent) * guide),
      rollerY + Math.sin(tangent) * guide);
    ctx.strokeStyle = '#cf814d';
    ctx.lineWidth = Math.max(2, r * 0.045);
    ctx.stroke();
    sprite('gear', x, y, radius * 1.99, angle);
    sprite('socket', x, y, radius * 0.66);
    sprite('stud', x, y, r * 0.28, angle);

    if (canJog) hit(id, direction < 0 ? 'Wind back one position' : 'Wind forward one position',
      x - r * 0.8, y - r * 0.8, r * 1.6, r * 1.6);
  }

  // The two guides lift a band of oxide tape over the sprung read head.
  ctx.beginPath();
  ctx.moveTo(center - rollerOffset, tapeY);
  ctx.lineTo(center + rollerOffset, tapeY);
  ctx.lineJoin = 'round';
  for (const [width, color] of [[0.092, '#03080d'], [0.064, '#985631'], [0.018, '#ffda86']] as const) {
    ctx.lineWidth = Math.max(1, width * r);
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  for (const side of [-1, 1]) {
    const x = center + side * rollerOffset;
    circle(x, rollerY + 3, guide * 1.24, '#000b');
    circle(x, rollerY, guide, brushed(rollerY - guide, guide * 2, brass));
    sprite('knob', x, rollerY, guide * 1.82, head * 2);
  }
  const bridge = Math.min(r * 0.36, separation - r * 0.94);
  const top = y + r * 0.26;
  ctx.fillStyle = brushed(top, tapeY - top, silver);
  ctx.beginPath();
  ctx.roundRect(center - bridge, top, bridge * 2, tapeY - top + 4, bridge * 0.3);
  ctx.fill();
  ctx.fillStyle = '#071015';
  ctx.fillRect(center - bridge * 0.76, top + 3, bridge * 1.52, tapeY - top - 4);
  const focus = ease('open', hover === 'open' ? 1 : 0, 110);
  sprite('lens', center, top + bridge, bridge * (1.83 + 0.23 * focus));
  const target = Math.max(22, bridge);
  hit('open', 'Inspect current record', center - target, top + bridge - target, 2 * target, 2 * target);
  ctx.fillStyle = brushed(tapeY - 4, 9, brass);
  ctx.fillRect(center - bridge * 0.62, tapeY - 4, bridge * 1.24, 9);

  const margin = w * 0.05;
  const inset = margin + 8;
  const span = w - inset * 2;
  const gap = span / Math.max(1, last);
  const depth = h - rail;
  const baseline = rail + depth * 0.82;
  const max = Math.max(1, ...levels.map((value) => value ?? 0));
  const bar = Math.min(32, gap * 0.74);
  const position = (i: number) => last ? inset + gap * i : center;
  ctx.fillStyle = brushed(rail, depth, ['#000b', '#061116', '#0e2028', '#02070c']);
  ctx.fillRect(margin - 6, rail, w - 2 * margin + 12, depth);
  ctx.fillStyle = '#738e92';
  ctx.fillRect(margin - 6, rail, w - 2 * margin + 12, 1);
  ctx.fillRect(margin - 6, baseline, w - 2 * margin + 12, 1);
  const cyan = brushed(rail, depth, ['#dbfff4', '#51dece', '#0a7f83', '#10434c']);
  const amber = brushed(rail, depth, ['#fff6d4', '#ffcd71', '#c56b2f', '#895235']);
  levels.forEach((value, i) => {
    const x = position(i);
    const width = Math.min(bar, (x - margin + 5) * 2, (w - margin - x + 5) * 2);
    ctx.fillStyle = '#688695';
    ctx.fillRect(x, baseline + 3, 1, depth * (i % 5 ? 0.045 : 0.095));
    if (value == null) {
      ctx.fillStyle = '#c7b6e4';
      ctx.fillRect(x - width / 2, baseline - 5, width, 2);
    } else if (value > 0) {
      const height = depth * 0.67 * Math.log1p(value) / Math.log1p(max);
      ctx.fillStyle = i <= head ? cyan : amber;
      ctx.fillRect(x - width / 2, baseline - height, width, height);
      ctx.fillStyle = '#fff7';
      ctx.fillRect(x - width / 2, baseline - height, width, 1);
    }
  });
  const cursor = position(head);
  ctx.shadowColor = '#4dffed';
  ctx.shadowBlur = 10;
  ctx.fillStyle = '#c0fff9';
  ctx.fillRect(cursor - 1, rail + 1, 2, depth - 1);
  ctx.beginPath();
  ctx.moveTo(cursor - 7, rail - 2);
  ctx.lineTo(cursor + 7, rail - 2);
  ctx.lineTo(cursor, rail + 8);
  ctx.fill();
  ctx.restore();
}
