import { formatDurationMicros } from './CodeIndexPipeline.tsx';
import { formatMicrosUtc } from '../../ui/format.ts';
import type { SceneFrame } from '../../viz/scene/Stage.tsx';
import {
  EVIDENCE_SOURCES, coverageLabel, coverageSentence, evidenceStateLabel, scopeCoverage, timelineModel,
  type EvidenceSourceId, type EvidenceState, type EvidenceSummary,
} from './evidence.ts';

type Context = CanvasRenderingContext2D;
type Ink = string | CanvasGradient;
const turn = Math.PI * 2;
const aqua = '#78ffeb';
const gold = '#ffd094';
const names: Record<EvidenceSourceId, string> = {
  observations: 'Observations', doctor: 'Doctor', adoption: 'Adoption', retrieval: 'Retrieval',
  pipeline: 'Code index', hooks: 'Hook hints', budgets: 'Budgets', analytics: 'Analytics',
  telemetry: 'Store telemetry', findings: 'Store findings',
};
const lamps: Record<EvidenceState, string> = {
  measured: '#91e7df', empty: '#b2ccd5', partial: gold, stale: '#ffb574', building: '#c3aeff',
  loading: '#adc4dd', denied: '#ffa49b', failed: '#ff9585', unavailable: '#afbfcc', restricted: '#d4b5f8',
};

function lamp(source: EvidenceSummary) {
  return source.freshness?.state === 'stale' ? lamps.stale : lamps[source.state];
}

function stateText(source: EvidenceSummary) {
  return source.freshness?.state === 'stale' && source.state !== 'stale'
    ? `${source.state} · stale`
    : evidenceStateLabel(source.state);
}

function arc(ctx: Context, x: number, y: number, r: number, ink: Ink, weight = 0, from = 0, to = turn) {
  ctx.beginPath();
  ctx.arc(x, y, r, from, to);
  if (weight) {
    ctx.lineWidth = weight;
    ctx.strokeStyle = ink;
    ctx.stroke();
  } else {
    ctx.fillStyle = ink;
    ctx.fill();
  }
}

function line(ctx: Context, x: number, y: number, u: number, v: number, color: Ink, weight = 1) {
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(u, v);
  ctx.lineWidth = weight;
  ctx.strokeStyle = color;
  ctx.stroke();
}

function print(ctx: Context, text: string, x: number, y: number, size: number, ink: string,
  width: number, align: CanvasTextAlign = 'center', mono = false) {
  ctx.font = mono ? `500 ${size}px "IBM Plex Mono", monospace` : `600 ${size}px "IBM Plex Sans Variable", sans-serif`;
  ctx.fillStyle = ink;
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y, width);
}

function alloy(ctx: Context, r: number, brass = false) {
  const gradient = ctx.createLinearGradient(-r * 0.6, -r * 0.8, r * 0.6, r * 0.8);
  const stops = brass
    ? ['#684222', '#ffe4b0', '#9a6338', '#402a1d', '#dfaf6c', '#fff0cd', '#69442a']
    : ['#688392', '#e5f7ff', '#668293', '#172d3c', '#436274', '#aec8d0', '#142734'];
  stops.forEach((ink, i) => gradient.addColorStop(i / (stops.length - 1), ink));
  return gradient;
}

function housing(frame: SceneFrame, r: number) {
  const { ctx } = frame;
  const steel = alloy(ctx, r);
  const brass = alloy(ctx, r, true);
  ctx.save();
  ctx.shadowColor = '#000d';
  ctx.shadowBlur = r * 0.13;
  ctx.shadowOffsetY = r * 0.09;
  arc(ctx, 0, r * 0.026, r, '#02070a');
  ctx.restore();
  arc(ctx, 0, 0, r, steel);
  arc(ctx, 0, 0, r * 0.985, '#122330');
  arc(ctx, 0, 0, r * 0.967, steel, r * 0.01);
  arc(ctx, 0, 0, r * 0.92, '#03090d', r * 0.06);
  arc(ctx, 0, 0, r * 0.917, brass, r * 0.018);
  frame.sprite('lens', 0, 0, r * 2.09);
  arc(ctx, 0, 0, r * 0.85, '#051219');
  arc(ctx, 0, 0, r * 0.842, brass, r * 0.013);
  const glass = ctx.createRadialGradient(-r * 0.16, -r * 0.22, 0, 0, 0, r * 0.84);
  glass.addColorStop(0, '#18414a');
  glass.addColorStop(0.54, '#0c2932');
  glass.addColorStop(0.9, '#061a21');
  glass.addColorStop(1, '#010709');
  arc(ctx, 0, 0, r * 0.834, glass);
  arc(ctx, 0, 0, r * 0.824, '#97d9df52', 1.2);
  ctx.save();
  ctx.clip();
  for (let i = -16; i <= 16; i++) {
    const t = i * r / 16;
    const color = i % 4 ? '#7ccecf0d' : '#7ccecf17';
    line(ctx, t, -r, t, r, color);
    line(ctx, -r, t, r, t, color);
  }
  ctx.rotate(-0.48);
  const reflection = ctx.createLinearGradient(0, -r, 0, r);
  reflection.addColorStop(0, '#c4f7ff44');
  reflection.addColorStop(0.3, '#c4f7ff05');
  reflection.addColorStop(0.31, '#c4f7ff10');
  reflection.addColorStop(0.45, 'transparent');
  ctx.fillStyle = reflection;
  ctx.fillRect(-r, -r, 2 * r, 2 * r);
  ctx.restore();
}

// Each source owns exactly one lane, even if several share the same read.
// No lines join the samples. A moving reticle is the user's selector only.
function trace(frame: SceneFrame, r: number, sources: EvidenceSummary[], active: EvidenceSourceId) {
  const { ctx } = frame;
  const { marks, extent } = timelineModel(sources);
  const size = Math.max(11, Math.min(14, r * 0.056));
  const half = r * 0.57;
  const top = r * 0.045;
  const bottom = r * 0.41;
  const mid = (top + bottom) / 2;
  if (!extent) {
    print(ctx, 'No read times', 0, mid, size + 2, '#b8d1d7', r);
    return;
  }
  const span = extent.newestMicros - extent.oldestMicros;
  const lane = (bottom - top) / sources.length;
  const x = (position: number) => span ? (position * 2 - 1) * half : 0;
  const y = (id: EvidenceSourceId) => top + (EVIDENCE_SOURCES.indexOf(id) + 0.5) * lane;
  for (const source of sources) {
    line(ctx, -half, y(source.id), half, y(source.id), '#8fcbd51f');
  }
  const selected = marks.find(mark => mark.id === active);
  if (selected) {
    const u = frame.ease('probe-x', x(selected.position), 350);
    const v = frame.ease('probe-y', y(active), 350);
    line(ctx, u, top - 3, u, bottom + 3, '#70ffeebb');
    arc(ctx, u, v, Math.max(6, lane), aqua, 1.4);
  }
  ctx.save();
  for (const mark of marks) {
    const color = mark.id === active ? aqua : lamp(sources[EVIDENCE_SOURCES.indexOf(mark.id)]!);
    const u = x(mark.position);
    const v = y(mark.id);
    ctx.shadowBlur = mark.id === active ? 12 : 6;
    ctx.shadowColor = color;
    line(ctx, u - lane * 0.46, v, u + lane * 0.46, v, color, lane * 0.55);
    arc(ctx, u, v, lane * 0.22, '#eeffff');
  }
  ctx.restore();
  const label = span === 0 ? 'One read time' : `Read span · ${formatDurationMicros(span)}`;
  print(ctx, label, 0, r * 0.52, size, '#c3dbe1', 1.12 * r, 'center', true);
}

function dial(frame: SceneFrame, r: number, source: EvidenceSummary, sources: EvidenceSummary[]) {
  const { ctx } = frame;
  housing(frame, r);
  const pct = scopeCoverage(source);
  const from = -Math.PI * 0.92;
  const length = Math.PI * 0.84;
  arc(ctx, 0, 0, r * 0.76, '#07151e', r * 0.056, from, from + length);
  for (let i = 0; i <= 50; i++) {
    const a = from + length * i / 50;
    const x = r * Math.cos(a);
    const y = r * Math.sin(a);
    const lit = pct != null && pct > 0 && i * 2 <= pct;
    line(ctx, x * 0.736, y * 0.736, x * (i % 5 ? 0.777 : 0.815), y * (i % 5 ? 0.777 : 0.815),
      lit ? aqua : '#64808a', Math.max(1.5, r * 0.009));
  }
  if (pct != null) {
    ctx.save();
    ctx.shadowBlur = 10;
    ctx.shadowColor = aqua;
    arc(ctx, 0, 0, r * 0.703, aqua, 2, from, from + length * pct / 100);
    ctx.restore();
  }
  const small = Math.min(15, Math.max(11, r * 0.06));
  print(ctx, names[source.id], 0, -r * 0.505, small * 1.32, '#d8f1f6', r * 0.91);
  print(ctx, pct == null ? stateText(source) : coverageLabel(pct), 0, -r * 0.295,
    pct == null ? r * 0.14 : r * 0.245, pct == null ? lamp(source) : aqua, 1.14 * r);
  print(ctx, pct == null ? 'No coverage ratio' : 'Coverage', 0, -r * 0.09, small, '#bdd9dd', 1.07 * r, 'center', true);
  trace(frame, r, sources, source.id);
  const lift = frame.ease('inspect', frame.hover === 'inspect' ? 1 : 0);
  print(ctx, 'Inspect  ↗', 0, r * 0.69 - lift * 2, small * 1.15, lift > 0.2 ? '#fff7de' : gold, r * 0.83);
}

function channel(frame: SceneFrame, source: EvidenceSummary, active: boolean, x: number, y: number,
  side: number, size: number, room: number) {
  const { ctx } = frame;
  const lift = frame.ease(source.id, frame.hover === source.id ? 1 : active ? 0.65 : 0, 210);
  const ink = lamp(source);
  ctx.save();
  ctx.translate(x, y);
  ctx.shadowColor = '#01060a';
  ctx.shadowBlur = size * 0.14;
  ctx.shadowOffsetY = size * 0.1;
  arc(ctx, 0, 0, size * 0.42, '#081115');
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
  arc(ctx, 0, 0, size * 0.417, alloy(ctx, size / 2, true), 1.5);
  frame.sprite('socket', 0, 0, size * (1.05 + lift * 0.08), lift * 0.12);
  if (active || lift > 0.1) {
    ctx.shadowColor = aqua;
    ctx.shadowBlur = lift * 14;
    arc(ctx, 0, 0, size * 0.48, active ? aqua : '#9ad4d9', active ? 2 : 1);
  }
  ctx.shadowColor = ink;
  ctx.shadowBlur = source.observedAtMicros == null ? 0 : 9;
  arc(ctx, 0, 0, size * 0.13, '#061217');
  arc(ctx, 0, 0, size * 0.106, ink, source.observedAtMicros == null ? 1.5 : 0);
  ctx.shadowBlur = 0;
  const offset = side * (size / 2 + 7);
  const align = side > 0 ? 'left' : 'right';
  const font = Math.max(13, Math.min(17, size * 0.31));
  print(ctx, names[source.id], offset, -font * 0.6, font, active ? aqua : '#e4edf2', room, align);
  print(ctx, stateText(source), offset, font * 0.7, Math.max(11, font - 2), ink, room, align);
  ctx.restore();
  const time = source.observedAtMicros == null ? 'No read time' : formatMicrosUtc(source.observedAtMicros);
  const coverage = scopeCoverage(source) == null ? 'No coverage ratio' : coverageSentence(source.coverage);
  frame.hit(source.id, `${source.title} · ${stateText(source)} · ${coverage} · ${time}`,
    x - size / 2 - (side < 0 ? room + 7 : 0), y - size / 2, room + size + 7, size);
}

export function drawScope(frame: SceneFrame, summaries: Record<EvidenceSourceId, EvidenceSummary>, active: EvidenceSourceId) {
  const { ctx, width, height } = frame;
  const sources = EVIDENCE_SOURCES.map(id => summaries[id]);
  const compact = width < 700;
  const cx = width / 2;
  const bankHeight = compact ? Math.min(310, height * 0.46) : 0;
  const cy = (height - bankHeight) / 2;
  const r = compact ? Math.min(cy * 0.92, width * 0.46) : Math.min(cy - 33, (width - 350) * 0.46, 385);
  const size = compact ? Math.max(44, bankHeight / 5 - 5) : Math.max(44, Math.min(76, r * 0.28));
  if (!compact) {
    for (const x of [23, width - 23]) {
      for (const y of [20, height - 20]) frame.sprite('stud', x, y, 16);
    }
    print(ctx, '←  Drag to tune  →', cx, height - 14, 12, '#c3dbe1', 176, 'center', true);
  }
  const positions = sources.map((source, index) => {
    const side = index < 5 ? -1 : 1;
    const row = index % 5 - 2;
    const angle = (side < 0 ? Math.PI : 0) + side * row * 0.49;
    const x = compact ? cx + side * (size / 2 + 6) :
      cx + side * Math.min(cx - 118 - size / 2, r * (1.34 - 0.055 * row * row));
    const y = compact ? height - bankHeight / 2 + row * bankHeight / 5 : cy + row * r * 0.39;
    return { source, side, x, y, angle };
  });
  if (!compact) {
    for (const { source, side, x, y, angle } of positions) {
      const end = cx + r * Math.cos(angle);
      const dy = r * Math.sin(angle);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.bezierCurveTo(x - side * r * 0.3, y, end + side * r * 0.22, cy + dy, end, cy + dy);
      for (const [weight, ink] of [[10, '#040c13'], [6, '#625442'], [3, '#ab885e'],
        [1.5, source.id === active ? aqua : '#d7c4a6']] as const) {
        ctx.lineWidth = weight;
        ctx.strokeStyle = ink;
        ctx.stroke();
      }
    }
  }
  ctx.save();
  ctx.translate(cx, cy);
  dial(frame, r, summaries[active], sources);
  const angle = frame.ease('selector', positions[EVIDENCE_SOURCES.indexOf(active)]!.angle, 390);
  ctx.rotate(angle);
  ctx.shadowColor = aqua;
  ctx.shadowBlur = 9;
  arc(ctx, 0, 0, r * 0.984, aqua, 4, -0.12, 0.12);
  ctx.restore();
  for (const { source, side, x, y } of positions) {
    channel(frame, source, source.id === active, x, y, side, size,
      Math.min(190, Math.min(x, width - x) - size / 2 - 13));
  }
  frame.hit('inspect', `Inspect evidence for ${summaries[active].title}`, cx - r * 0.49, cy - r * 0.6, r * 0.98, r * 1.39);
}
