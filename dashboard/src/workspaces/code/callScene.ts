import type { SceneFrame } from '../../viz/scene/Stage';
import type { Junction, callPages } from './callFlow';
import { displayName } from './hubs';
import { editorLocation } from './instrumentGraph';
import { chassis, optic, type Point } from './instrumentOptics';

export function callScene(frame: SceneFrame, junction: Junction,
  sides: ReturnType<typeof callPages>[number], page: number, pages: number) {
  const { ctx, width: w, height: h, hit, hover, ease } = frame;
  const { node, incoming, outgoing } = junction;
  const narrow = w < 690;
  const cx = w * .5, cy = h * .5;
  const center = { x: narrow ? w * .18 : cx, y: cy };
  const radius = Math.min(h * .117, w * .062, 82);
  chassis(frame, (x, y, z = 0) => ({ x: cx + x * w * .485, y: cy + y * h * .47 - z * .4 }));
  // Keep the overview's elliptical race and bolted chassis around the
  // expanded junction. The two rails carry the actual caller/callee plates.
  const metal = ctx.createLinearGradient(0, 0, w, h);
  ['#2a4253', '#b4c9c8', '#33485d', '#132331', '#ddbe89', '#365267'].forEach(
    (c,i) => metal.addColorStop(i / 5, c));
  ctx.save();
  for (const scale of [1, .97]) {
    ctx.beginPath();
    ctx.ellipse(cx, cy, w * .45 * scale, h * .416 * scale, 0, 0, Math.PI * 2);
    ctx.strokeStyle = '#07111c'; ctx.lineWidth = 7; ctx.stroke();
    ctx.strokeStyle = metal; ctx.lineWidth = 2; ctx.stroke();
  }
  const wheel = radius * 1.72;
  ctx.translate(center.x, cy);
  ctx.scale(1, .9);
  ctx.shadowOffsetY = 8; ctx.shadowBlur = 14; ctx.shadowColor = '#010508';
  ctx.beginPath(); ctx.arc(0,0,wheel,0,Math.PI * 2);
  ctx.fillStyle = '#06121c'; ctx.fill(); ctx.strokeStyle = metal; ctx.lineWidth = 4; ctx.stroke();
  ctx.shadowColor = 'transparent';
  frame.sprite('gear', 0, 0, wheel * 2, ease('switch-angle', page + outgoing.length * .12, 430));
  ctx.restore();
  const cyan = '#7bede3', gold = '#ffc066';
  const name = displayName(node);
  const text = (str: string, x: number, y: number, color: string, limit: number,
    align: CanvasTextAlign = 'center', size = 14) => {
    ctx.font = '600 ' + size + 'px "IBM Plex Sans", system-ui';
    ctx.textBaseline = 'middle'; ctx.textAlign = align;
    if (ctx.measureText(str).width > limit) {
      str = str.slice(0, Math.ceil(limit / 6));
      while (str.length && ctx.measureText(str + '…').width > limit) str = str.slice(0, -1);
      str += '…';
    }
    ctx.lineJoin = 'round'; ctx.strokeStyle = '#06121d'; ctx.lineWidth = 5;
    ctx.strokeText(str, x, y); ctx.fillStyle = color; ctx.fillText(str, x, y);
  };
  // The junction is a physical dial. Ticks correspond to individual routes.
  for (let i = 0; i < incoming.length + outgoing.length; i++) {
    const a = i * Math.PI * 2 / (incoming.length + outgoing.length);
    ctx.beginPath();
    ctx.arc(center.x, cy, radius * 1.48, a, a + Math.PI * 1.66 / (incoming.length + outgoing.length));
    ctx.strokeStyle = (i < incoming.length ? cyan : gold) + '86'; ctx.lineWidth = 2; ctx.stroke();
  }
  const count = sides[0]!.length + sides[1]!.length;
  const sockets: Array<() => void> = [];
  let detail = '';
  for (const [side, beams] of sides.entries()) {
    const input = side === 0;
    const color = input ? cyan : gold;
    const caption = (input ? 'Called by' : 'Calls') + '  ·  ' + (input ? incoming : outgoing).length;
    text(caption, w * (input ? .23 : .77), h * .14, color, w * .34, 'center', narrow ? 12 : 15);
    beams.forEach((beam, index) => {
      const peer = input ? beam.from : beam.to;
      const key = (input ? 'in:' : 'out:') + peer.id;
      const label = displayName(peer);
      const row = narrow ? (input ? 0 : sides[0]!.length) + index : index;
      const rows = narrow ? count : beams.length;
      const y = cy + ((row + .5) / rows - .5) * h * .65;
      const bend = Math.abs(y - cy) / h;
      const x = w * (narrow ? .42 + .09 * bend : input ? .27 + bend * .17 : .73 - bend * .17);
      const point = { x, y };
      const angle = Math.atan2(y - cy, x - center.x);
      const port = { x: center.x + Math.cos(angle) * radius * 1.36,
        y: cy + Math.sin(angle) * radius * 1.24 };
      const a = input ? point : port, b = input ? port : point;
      const dx = b.x - a.x;
      const focused = hover === key || hover === beam.id;
      const glow = ease('call:' + beam.id, focused ? 1 : 0, 180);
      const path: Point[] = Array.from({ length: 41 }, (_, i) => {
        const t = i / 40, u = 1 - t;
        return { x: a.x + dx * (t ** 3 + 1.38 * t * u ** 2 + 1.62 * t ** 2 * u),
          y: a.y + (b.y - a.y) * (3 - 2 * t) * t ** 2 };
      });
      const mid = path[20]!;
      const verb = displayName(beam.from) + ' calls ' + displayName(beam.to);
      if (focused) detail = verb + (beam.sites.length > 1 ? ' · ' + beam.sites.length + ' sites' : '');
      hit(beam.id, verb, mid.x - 9, mid.y - 9, 18, 18, { points: path, radius: 6 });
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const p of path) ctx.lineTo(p.x, p.y);
      const line = (paint: string, gauge: number) => {
        ctx.strokeStyle = paint; ctx.lineWidth = gauge; ctx.stroke();
      };
      const gauge = (narrow ? 3.6 : 7) + glow * 2;
      ctx.shadowColor = '#000'; ctx.shadowOffsetY = 5; ctx.shadowBlur = 7;
      line('#02060a', gauge + 4);
      ctx.shadowOffsetY = 0; ctx.shadowColor = color; ctx.shadowBlur = 4 + glow * 10;
      line(input ? '#19585e' : '#813e0e', gauge + 1);
      line(color, gauge * .6);
      ctx.shadowBlur = 0;
      line('#fff9e8', .85 + glow);
      const n = Math.round(20 + glow * 7);
      const p = path[n]!, previous = path[n - 1]!;
      ctx.translate(p.x, p.y); ctx.rotate(Math.atan2(p.y - previous.y, p.x - previous.x));
      if (narrow) ctx.scale(.75, .75);
      ctx.beginPath(); ctx.moveTo(10, 0); ctx.lineTo(-7, -7); ctx.lineTo(-4, 0); ctx.lineTo(-7, 7); ctx.closePath();
      ctx.lineWidth = 3; ctx.strokeStyle = '#05121d'; ctx.stroke();
      ctx.fillStyle = focused ? '#fff' : color; ctx.fill();
      ctx.restore();
      ctx.beginPath(); ctx.arc(port.x, port.y, narrow ? 2.5 : 4, 0, Math.PI * 2);
      ctx.fillStyle = color; ctx.fill(); ctx.strokeStyle = '#05101b'; ctx.lineWidth = 1.5; ctx.stroke();
      sockets.push(() => {
        const r = Math.max(6, Math.min(narrow ? 13 : 33, .235 * h / rows));
        const sign = narrow || !input ? 1 : -1;
        const tx = x + sign * (r * 1.46 + 8);
        const space = (sign > 0 ? w - tx : tx) - w * .06;
        const address = editorLocation(peer);
        const multi = !narrow && h * .65 / rows >= 54 && space > 150;
        const depth = Math.min(h * .55 / rows, multi ? 54 : 33);
        const face = ctx.createLinearGradient(0,y-depth/2,0,y+depth/2);
        face.addColorStop(0,'#355065'); face.addColorStop(.14,'#142838');
        face.addColorStop(.7,'#0b1925'); face.addColorStop(1,'#05101c');
        ctx.beginPath();
        ctx.roundRect(sign > 0 ? x : .052 * w, y-depth/2,
          (sign > 0 ? w-x : x) - .052*w, depth, 5);
        ctx.fillStyle = face; ctx.fill(); ctx.lineWidth = 1.2;
        ctx.strokeStyle = focused ? color : metal; ctx.stroke();
        optic(frame, { x, y, r, depth: 0, lift: r * .24 }, !input, false, glow, .85);
        text(label, tx, y - (multi ? 9 : 0), focused ? color : '#eff8ff', space,
          sign > 0 ? 'left' : 'right', narrow ? 12 : 15);
        if (multi && address) text(address.split('/').at(-1)!, tx, y + 11, '#a6bdca', space,
          sign > 0 ? 'left' : 'right', 12);
        hit(key, 'Follow ' + label + ' · ' + (address ?? peer.id), sign > 0 ? x - r : w * .06,
          y - Math.max(12, r), space + r * 2.46 + 8, Math.max(24, r * 2));
      });
    });
  }
  for (const draw of sockets) draw();
  const key = 'lens:' + node.id;
  optic(frame, { ...center, r: radius, depth: 0, lift: radius * .27 }, true, true, hover === key ? 1 : 0, .83);
  text(name, narrow ? cx : center.x, narrow ? h * .055 : cy + radius * 1.7 + 14,
    '#ffda9b', narrow ? w * .75 : w * .34, 'center', narrow ? 14 : 18);
  hit(key, 'Open ' + name + ' · ' + (editorLocation(node) ?? node.id),
    center.x - radius, cy - radius, radius * 2, radius * 2);
  const range = pages > 1 ? ' · ' + (page + 1) + '/' + pages : '';
  text(detail || 'Calls among neighbors' + range, cx, h * .874, '#c1d1d9', w * .81, 'center', narrow ? 12 : 14);
}
