import type { SceneFrame } from '../../viz/scene/Stage';
import { editorLocation } from './instrumentGraph';
import { displayName } from './hubs';
import { optic, chassis, type Point } from './instrumentOptics';
import { home, type Camera } from './instrumentScene';
import type { DenseGraph } from './denseGraph';

const turn = Math.PI * 2;

export function denseScene(frame: SceneFrame, graph: DenseGraph, camera: Camera) {
  const { width, height, ctx, ease, hover, hit } = frame;
  const { pin, fibers, points, colors } = graph;
  const zoom = ease('dense-zoom', camera.zoom, 320);
  const spin = ease('dense-spin', camera.roll - home.roll, 130);
  const tilt = ease('dense-tilt', camera.tilt, 130);
  const rx = width * .48 * zoom;
  const ry = height * .455 * zoom * Math.min(1.04, tilt / home.tilt);
  const size = Math.min(rx, ry);
  const cx = width * .5 + ease('dense-x', camera.x, 125) * width;
  const cy = height * .49 + ease('dense-y', camera.y, 125) * height;
  const center = { x: cx, y: cy };
  const polar = (angle: number, r: number) => ({
    x: cx + rx * r * Math.cos(angle + spin),
    y: cy + ry * r * Math.sin(angle + spin),
  });
  chassis(frame, (x, y, z = 0) => ({ x: cx + x * rx, y: cy + y * ry - z * .45 }));
  const selected = hover?.startsWith('lens:') ? graph.nodes.get(hover.slice(5)) : undefined;
  const active = fibers.get(hover ?? '');
  const positions = new Map<string, Point>([[pin.id, center]]);
  for (const { node, angle, radius } of points) {
    positions.set(node.id, polar(angle, radius));
  }
  const hot = new Set<string>();
  const scale = size / Math.sqrt(points.length);
  const bead = Math.max(2, Math.min(11, scale * .28));
  const halo = Math.min(9, scale * .36);
  function stroke(color: string, gauge: number) {
    ctx.strokeStyle = color;
    ctx.lineWidth = gauge;
    ctx.stroke();
  }
  // Each engraved contact marks a loaded neighbour in declaration order.
  for (const ring of [.26, .29, .90]) {
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx * ring, ry * ring, 0, 0, turn);
    stroke('#020e1c', 3);
    stroke('#97bcd176', 1);
  }
  for (const { angle, color } of points) {
    const a = polar(angle, .9);
    const b = polar(angle, .913);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    stroke(color + 'a0', 1.4);
  }

  const routes = [...fibers.values()].map(f => {
    const lit = active === f || (selected && selected !== pin && (f.from === selected || f.to === selected));
    if (lit) { hot.add(f.from.id); hot.add(f.to.id); }
    return { ...f, lit: !!lit };
  });
  routes.sort((a, b) => Number(a.lit) - Number(b.lit));
  let readout = selected && [displayName(selected), selected.kind, editorLocation(selected) ?? (selected.name ? selected.id : '')].join(' · ');
  for (const link of routes) {
    const { id, from, to, sites, lit } = link;
    const kind = sites[0]!.kind;
    const color = colors.get(kind)!;
    const a = positions.get(from.id)!;
    const b = positions.get(to.id)!;
    const direct = from === pin || to === pin;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    // Bend in dial space so arcs stay inside the plate at every aspect ratio.
    const bow = direct ? .24 : .42;
    const direction = to === pin ? -1 : 1;
    const control = from === to ? { x: a.x + 4 * bead, y: a.y - 5 * bead } : {
      x: (a.x + b.x) / 2 - dy * rx / ry * bow * direction,
      y: (a.y + b.y) / 2 + dx * ry / rx * bow * direction,
    };
    const extent = Math.hypot((control.x - cx) / rx, (control.y - cy) / ry);
    if (extent > .95 && from !== to) {
      control.x = cx + (control.x - cx) * .95 / extent;
      control.y = cy + (control.y - cy) * .95 / extent;
    }
    const mid = { x: (a.x + b.x + 2 * control.x) / 4, y: (a.y + b.y + 2 * control.y) / 4 };
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    if (from === to) ctx.bezierCurveTo(control.x, control.y, a.x - 4 * bead, control.y, b.x, b.y);
    else ctx.quadraticCurveTo(control.x, control.y, b.x, b.y);
    const weight = Math.min(3, .75 + Math.log2(sites.length) * .55 + zoom * .2);
    if (lit) {
      stroke(color + '66', weight + 5);
      stroke('#fff9d0', weight + 1);
    } else {
      stroke(color + '20', weight + 2);
      stroke(color + (active || selected && selected !== pin ? '40' : direct ? '9c' : '7f'), weight);
    }
    if (from === to) { mid.x = a.x; mid.y = a.y - 3.75 * bead; }
    const label = displayName(from) + ' → ' + kind + ' → ' + displayName(to);
    if (active?.id === id) readout = label;
    hit(id, label, mid.x - 4, mid.y - 4, 8, 8);
    if (lit && from !== to) {
      ctx.save();
      ctx.translate(mid.x, mid.y);
      ctx.rotate(Math.atan2(dy, dx));
      ctx.beginPath();
      ctx.moveTo(6, 0); ctx.lineTo(-5, -4); ctx.lineTo(-5, 4); ctx.closePath();
      ctx.fillStyle = '#fffde4'; ctx.fill();
      ctx.restore();
    }
  }
  const labels: { x: number; y: number; text: string; highlighted: boolean }[] = [];
  const labelStep = Math.ceil(points.length / Math.max(3, Math.floor(size / 37)));
  points.forEach(({ node, color, angle }, i) => {
    const { x, y } = positions.get(node.id)!;
    const lit = hot.has(node.id) || node === selected;
    const radius = bead * (lit ? 1.22 : 1);
    ctx.beginPath();
    if (node.kind === 'endpoint only') ctx.rect(x - radius, y - radius, radius * 2, radius * 2);
    else ctx.arc(x, y, radius, 0, turn);
    ctx.fillStyle = '#05101b';
    ctx.fill();
    stroke('#020910', radius * .7);
    stroke(lit ? '#fff8c9' : color, Math.max(1, radius * .26));
    if (radius > 4 && node.kind !== 'endpoint only') frame.sprite('lens', x, y, radius * 2);
    ctx.beginPath();
    ctx.arc(x, y, radius * .47, 0, turn);
    ctx.fillStyle = lit ? '#fff' : color;
    ctx.fill();
    const h = Math.max(2, halo);
    hit('lens:' + node.id, [displayName(node), node.kind, editorLocation(node) ?? node.id].join(' · '),
      x - h, y - h, 2 * h, 2 * h);
    if (node === selected || (active && lit) || (!active && (!selected || selected === pin) && i % labelStep === 0)) {
      const p = polar(angle, .49);
      if (!lit && size > 230) {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(x, y);
        stroke('#020a13', 2.6);
        stroke(color, .9);
      }
      labels.push({ x: lit ? x : p.x, y: lit ? y - radius - 19 : p.y, text: displayName(node), highlighted: lit });
    }
  });
  const r = Math.max(16, size * .178);
  optic(frame, { ...center, r, lift: r * .14, depth: 0 }, true, true, selected === pin ? 1 : 0, tilt);
  hit('lens:' + pin.id, displayName(pin), cx - r, cy - r, r * 2, r * 2);
  function caption(x: number, y: number, text: string, highlight: boolean, maxWidth: number) {
    ctx.font = (highlight ? '600 14px' : '500 13px') + ' system-ui';
    const max = Math.min(maxWidth, width - 22);
    if (ctx.measureText(text).width > max) {
      text = text.slice(0, Math.floor(max / 7));
      while (text && ctx.measureText(text + '…').width > max) text = text.slice(0, -1);
      text += '…';
    }
    const w = ctx.measureText(text).width + 14;
    x = Math.max(w / 2 + 2, Math.min(width - w / 2 - 2, x));
    y = Math.max(14, Math.min(height - 14, y));
    ctx.beginPath();
    ctx.roundRect(x - w / 2, y - 12, w, 24, 5);
    ctx.fillStyle = '#03101af0'; ctx.fill();
    stroke(highlight ? '#e0ac68' : '#659499', 1);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = highlight ? '#ffe5b2' : '#c4ebed';
    ctx.fillText(text, x, y);
  }
  for (const label of labels) {
    if ((label.highlighted || size > 230) && label.x > 0 && label.x < width && label.y > 0 && label.y < height) {
      caption(label.x, label.y, label.text, label.highlighted, label.highlighted ? Math.min(222, width - 20) : Math.min(142, rx * .26));
    }
  }
  if (cx > 0 && cx < width && cy + r + 28 < height) caption(cx, cy + r + 19, displayName(pin), true, rx * .5);
  if (readout) caption(width / 2, height - 18, readout, true, width - 30);
}
