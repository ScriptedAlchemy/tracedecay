import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FieldScene } from '../../viz/graph/fieldRenderers/scene';
import type { ProjectRegistryEntry } from '../../contracts/generated';
import { relativeAge } from '../../ui/time';
import { Stage, type SceneFrame } from '../../viz/scene/Stage';
import { useLiveActivity } from '../../data/sse/useEvents';
import { useActivationField } from '../../viz/graph/useActivationField';
import { FIELD_HALF_LIFE_MS, strikeFor } from './registryScene';
import { arrangeAtlas, frameSeats, orderedBodies, type Camera } from './opticalLayout';
import { enamel, engraving, lens } from './optics';

export type AtlasCamera = Camera & { columns: number; rows: number; close: number };

type FieldProps = {
  locations?: ReadonlyMap<string, string>;
  registry?: ReadonlyMap<string, ProjectRegistryEntry>;
  savedCamera?: React.RefObject<AtlasCamera | null>;
  scene: FieldScene;
  label: string;
  focus?: ReadonlySet<string> | null;
  inspectedId: string | null;
  onInspect(id: string | null): void;
  onSelect(id: string): void;
  onBack?(): void;
};

export function OpticalField({
  scene, label, focus = null, inspectedId, onInspect, onSelect, onBack, registry, locations, savedCamera,
}: FieldProps) {
  const bodies = useMemo(() => orderedBodies(scene), [scene]);
  const [manual, setManual] = useState<AtlasCamera | null>(() => savedCamera?.current ?? null);
  const shown = useRef<Camera | null>(null);
  const bounds = useRef({ columns: 1, rows: 1, fit: 1, close: 1 });
  const hover = useRef<string | null>(null);
  const activation = useActivationField(FIELD_HALF_LIFE_MS);
  const { pulses, revision } = useLiveActivity();
  const expiry = useRef<number | null>(null);
  useLayoutEffect(() => () => {
    if (expiry.current != null) window.clearTimeout(expiry.current);
  }, []);
  const latest = useRef(new Map<string, string>());
  const last = useRef(revision);
  useLayoutEffect(() => {
    const unseen = Math.min(revision - last.current, pulses.length);
    last.current = revision;
    if (!scene.columns || unseen <= 0) return;
    activation.tick(performance.now());
    for (const pulse of pulses.slice(-unseen)) {
      const strike = strikeFor(pulse, scene);
      if (!strike) continue;
      latest.current.set(strike.touched, strike.label + ' · ' + new Date(pulse.at).toLocaleTimeString());
      activation.strike([strike.touched], strike.energy);
      activation.strike(strike.hop, strike.energy / 3);
    }
  }, [activation, pulses, revision, scene]);

  function setCamera(camera: Camera | null) {
    const { columns, rows, close } = bounds.current;
    const next = camera && { ...camera, columns, rows, close };
    if (!focus && savedCamera) savedCamera.current = next;
    setManual(next);
  }
  const previousFocus = useRef(focus);
  useLayoutEffect(() => {
    if (focus !== previousFocus.current) setManual(focus ? null : savedCamera?.current ?? null);
    previousFocus.current = focus;
  }, [focus, savedCamera]);
  function move(dx: number, dy: number, zoom: number) {
    const base = shown.current;
    if (!base) return;
    const { columns, rows, fit, close } = bounds.current;
    const next = {
      x: Math.max(-0.25, Math.min(columns - 0.75, base.x - dx / base.scale)),
      y: Math.max(-0.25, Math.min(rows - 0.75, base.y - dy / base.scale)),
      scale: Math.max(fit * 0.6, Math.min(close * 2, base.scale * zoom)),
    };
    shown.current = next;
    setCamera(next);
  }
  function fit() {
    const { columns, rows, fit } = bounds.current;
    setCamera({ x: (columns - 1) / 2, y: (rows - 1) / 2, scale: fit });
  }

  const layout = useRef<{ scene: FieldScene; width: number; height: number; atlas: ReturnType<typeof arrangeAtlas> } | null>(null);
  function draw(frame: SceneFrame) {
    const { width, height, ctx, ease } = frame;
    if (layout.current?.scene !== scene || layout.current.width !== width || layout.current.height !== height) {
      layout.current = { scene, width, height, atlas: arrangeAtlas(scene, bodies, width, height) };
    }
    const { atlas } = layout.current;
    bounds.current = atlas;
    const target = manual && manual.columns === atlas.columns && manual.rows === atlas.rows && manual.close === atlas.close
      ? manual : frameSeats(atlas, focus, width, height);
    const x = ease('pan-x', target.x, 230);
    const y = ease('pan-y', target.y, 230);
    const scale = ease('scale', target.scale, 380);
    shown.current = { x, y, scale };
    if (hover.current !== frame.hover) {
      hover.current = frame.hover;
      if (frame.hover) onInspect(frame.hover);
    }
    const hot = frame.hover ?? (focus?.size === 1 ? focus.values().next().value : null) ??
      (inspectedId && atlas.seats.has(inspectedId) ? inspectedId : null);
    const warm = activation.tick(frame.now);
    if (warm && expiry.current == null) {
      // Heat is a fading measurement. A quiet scene can sleep between samples.
      expiry.current = window.setTimeout(() => {
        expiry.current = null;
        frame.invalidate();
      }, frame.reducedMotion ? 1000 : 100);
    }
    for (const id of latest.current.keys()) {
      if (!activation.heatOf(id)) latest.current.delete(id);
    }
    enamel(frame);
    const solo = bodies.length === 1;
    const wide = solo && width > height * 1.45 && width >= 670 && height > 350;
    const cx = width * (wide ? 0.355 : 0.5);
    const cy = height * (wide ? 0.55 : 0.5);
    const now = Date.now() / 1000;
    const points = new Map<string, { x: number; y: number }>();
    for (const seat of atlas.seats.values()) {
      const px = cx + (seat.x - x) * scale;
      const py = cy + (seat.y - y) * scale;
      points.set(seat.body.id, { x: px, y: py + (registry && seat.body.role === 'body' ? 0.185 : 0) * scale });
    }
    for (const path of scene.paths) {
      const a = points.get(path.source), b = points.get(path.target);
      if (!a || !b) continue;
      const lit = path.target === hot || path.source === hot;
      const heat = registry ? activation.heatOf(path.target) : 0;
      if (!registry && !lit && hot) continue;
      if (Math.max(a.x, b.x) < 0 || Math.min(a.x, b.x) > width ||
        Math.max(a.y, b.y) + scale < 0 || Math.min(a.y, b.y) > height) continue;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.bezierCurveTo(a.x, a.y + scale * 0.21, b.x, b.y + scale * 0.16, b.x, b.y);
      if (lit || heat) {
        ctx.lineWidth = 7;
        ctx.strokeStyle = '#02080bc9';
        ctx.stroke();
      }
      ctx.lineWidth = lit ? 3 : 1.6;
      ctx.strokeStyle = heat ? '#fac583' : lit ? '#9afaf5' : registry ? '#648c9d' : '#6196b261';
      ctx.stroke();
    }
    for (const { body, radius } of atlas.seats.values()) {
      const point = points.get(body.id)!;
      const { x: px, y: py } = point;
      if (px < -scale || py < -scale || px > width + scale || py > height + scale) continue;
      const heat = activation.heatOf(body.id);
      if (body.role === 'hub') {
        frame.sprite(heat ? 'stud' : 'socket', px, py, radius * scale * 2);
        continue;
      }
      const selected = body.id === hot;
      const amount = ease('lift:' + body.id, selected ? 1 : 0, 250);
      const r = radius * scale;
      const center = py - (registry ? r * 0.54 : 0);
      const reach = Math.min(scale * (registry ? .48 : .32), Math.max(22, r * 1.04));
      const foot = py + r * (registry ? 0.43 : 0.63);
      const top = registry ? py - 1.86 * r : py - Math.max(r * .69, Math.min(18, scale * .3));
      const nameSize = Math.min(30, Math.max(12, scale * 0.055));
      const showLabel = solo || selected || (registry ? scale >= 115 : scale >= 150 || (scale >= 74 && radius >= .31));
      const showReading = solo || (selected && (registry || scale > 135)) || scale >= (registry ? 215 : 185);
      const plateHeight = !wide && (solo || scale >= 115) ? nameSize + (scale >= 215 ? 23 : 5) : 0;
      const right = wide ? px + Math.max(reach, width * 0.61) : px + reach;
      const location = locations?.get(body.id);
      frame.hit(body.id, [body.label, ...body.detail, location].filter(Boolean).join(' · '), px - reach,
        registry ? Math.min(top, center - 18) : top, right - px + reach,
        registry ? Math.max(36, foot + plateHeight - Math.min(top, center - 18)) : 2 * (py - top) + plateHeight);
      ctx.save();
      ctx.translate(px, py);
      ctx.globalAlpha = focus && !focus.has(body.id) ? 0.3 : hot && !selected ? 0.73 : 1;
      lens(frame, body, r, amount, heat);
      if (showLabel) {
        const span = scale * (registry ? .96 : 1.2);
        const textWidth = wide ? width * .36 : Math.min(width * .94, selected ? Math.max(150, span) : span);
        ctx.textAlign = wide ? 'left' : 'center';
        ctx.translate(wide ? width * 0.25 : 0, wide ? -scale * 0.255 : foot - py + nameSize);
        engraving(ctx, body.label, textWidth, nameSize, 0, true);
        const project = registry?.get(body.id);
        const age = 'seen ' + (relativeAge(project?.last_seen_at, now) ?? 'unknown');
        const reading = registry ? (body.mass?.toLocaleString() + ' indexed · ' + age) : location ?? body.kind;
        if (showReading) engraving(ctx, reading, textWidth, solo ? 14 : 11, solo ? 26 : 17, false);
        if (location && selected && !registry && scale >= 205) {
          engraving(ctx, body.kind, textWidth, 11, 33, false);
        }
        if (wide && project) {
          engraving(ctx, project.head_branch ? 'head ' + project.head_branch : 'head absent', textWidth, 13, 54, false);
          const items = ['stores ' + project.store_count.toLocaleString(), 'artifacts ' + project.artifact_count.toLocaleString()];
          items.forEach((value, i) => {
            ctx.fillStyle = i ? '#87ecdf' : '#cfabfa';
            ctx.fillRect(0, 84 + i * 26, 9, 9);
            ctx.save();
            ctx.translate(20, 0);
            engraving(ctx, value, textWidth - 20, 14, 93 + i * 26, false);
            ctx.restore();
          });
        }
      }
      ctx.restore();
      const event = latest.current.get(body.id);
      if (heat && event && (selected || solo || scale > 210)) {
        ctx.save();
        ctx.translate(px, py - r * 1.52);
        ctx.textAlign = 'center';
        ctx.fillStyle = '#1c110be8';
        const span = Math.min(240, width - 10, scale * 0.95);
        ctx.fillRect(-span / 2, -16, span, 22);
        engraving(ctx, event, span - 8, 12, 0, false, '#ffce8c');
        ctx.restore();
      }
    }
  }
  return (
    <div className="relative min-h-0 flex-1" onKeyDown={(e) => {
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === '+' || e.key === '=' || e.key === '-') move(0, 0, e.key === '-' ? 0.75 : 1.33);
    }}>
      <Stage label={label} draw={draw} onPick={onSelect} selectedId={inspectedId}
        touchAction="none" onDrag={(dx, dy) => move(dx, dy, 1)}
        onBack={() => { onInspect(null); onBack?.(); setCamera(null); }} />
      <div className="absolute bottom-1 left-2 flex text-xs text-[#b7cdd1]" role="group" aria-label="Field camera">
        <button className="td-hit px-3" aria-label="Zoom out field" onClick={() => move(0, 0, 0.75)}>−</button>
        <button className="td-hit px-3" aria-label="Zoom in field" onClick={() => move(0, 0, 1.33)}>+</button>
        <button className="td-hit px-3" onClick={fit}>Fit</button>
      </div>
    </div>
  );
}
