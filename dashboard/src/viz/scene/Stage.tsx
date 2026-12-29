import { useId, useLayoutEffect, useRef, type CSSProperties } from 'react';
import { Motion, navigate, pick, type Target } from './motion.ts';

const tiles = ['lens', 'stud', 'reel', 'prism', 'gear', 'disc', 'socket', 'knob', 'crystal'] as const;
type Tile = (typeof tiles)[number];

export type SceneFrame = {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  now: number;
  dt: number;
  light: boolean;
  reducedMotion: boolean;
  hover: string | null;
  hit(id: string, label: string, x: number, y: number, width: number, height: number, stroke?: Target['stroke']): void;
  ease(key: string, target: number, durationMs?: number): number;
  invalidate(): void;
  sprite(name: Tile, cx: number, cy: number, size: number, rotationRadians?: number): void;
};

type StageProps = {
  label: string;
  draw(frame: SceneFrame): void;
  onPick?(id: string): void;
  selectedId?: string | null;
  onDrag?(dx: number, dy: number): void;
  onBack?(): void;
  className?: string;
  style?: CSSProperties;
  touchAction?: 'none' | 'pan-y' | 'pan-x';
};

let atlas: HTMLImageElement | undefined;
function optics() {
  if (!atlas) {
    atlas = new Image();
    atlas.src = new URL('./optics.webp', import.meta.url).href;
  }
  return atlas;
}

function engrave(ctx: CanvasRenderingContext2D, image: HTMLImageElement): SceneFrame['sprite'] {
  return (name, x, y, size, rotation = 0) => {
    if (!(size > 0) || !image.naturalWidth) return;
    const tile = image.naturalWidth / 3;
    const i = tiles.indexOf(name);
    ctx.save();
    ctx.translate(x, y);
    if (rotation) ctx.rotate(rotation);
    ctx.drawImage(image, (i % 3) * tile, Math.floor(i / 3) * tile, tile, tile,
      -size / 2, -size / 2, size, size);
    ctx.restore();
  };
}

type Press = { pointer: number; x: number; y: number; id: string | undefined; moved: boolean };

export function Stage(props: StageProps) {
  const { label, className, style, touchAction = 'pan-y' } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const choicesRef = useRef<HTMLDivElement>(null);
  const controls = useRef(props);
  const request = useRef<() => void>(() => {});
  const prefix = useId();
  useLayoutEffect(() => {
    controls.current = props;
    request.current();
  });
  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const choices = choicesRef.current!;
    const root = canvas.parentElement!;
    const motion = new Motion();
    const abort = new AbortController();
    const events = { signal: abort.signal };
    const media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const image = optics();
    let keyboard: string | undefined;
    let hover: string | undefined;
    let press: Press | undefined;
    let targets: Target[] = [];
    let previous = 0;
    let frame = 0;
    let visible = true;
    let width = 0;
    let height = 0;
    let ctx: CanvasRenderingContext2D | null = null;

    function invalidate() {
      if (!frame && visible && width && height && !document.hidden && !abort.signal.aborted) {
        frame = requestAnimationFrame(paint);
      }
    }
    request.current = invalidate;
    function highlight(id?: string) {
      keyboard = id;
      hover = undefined;
      invalidate();
    }
    function describe(next: Target[]) {
      if (targets.length !== next.length || next.some((t, i) =>
        t.id !== targets[i]?.id || t.label !== targets[i]?.label)) {
        choices.replaceChildren(...next.map((target, i) => {
          const option = document.createElement('div');
          option.id = prefix + '-' + i;
          option.setAttribute('role', 'option');
          option.textContent = target.label;
          option.onclick = () => controls.current.onPick?.(target.id);
          return option;
        }));
      }
      targets = next;
      const { selectedId } = controls.current;
      const selected = targets.findIndex(t => t.id === selectedId);
      const before = choices.querySelector('[aria-selected="true"]');
      const after = choices.children[selected];
      if (before !== after) {
        before?.removeAttribute('aria-selected');
        after?.setAttribute('aria-selected', 'true');
      }
      if (keyboard && !targets.some(t => t.id === keyboard)) {
        keyboard = targets[selected]?.id ?? targets[0]?.id;
        invalidate();
      }
      const index = targets.findIndex(t => t.id === keyboard);
      const active = choices.children[index];
      if (active) {
        if (root.getAttribute('aria-activedescendant') !== active.id) {
          root.setAttribute('aria-activedescendant', active.id);
        }
      } else root.removeAttribute('aria-activedescendant');
      return targets[index];
    }
    function paint(now: number) {
      frame = 0;
      if (!visible || !width || !height || document.hidden) return;
      ctx ??= canvas.getContext('2d');
      if (!ctx) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(10_000_000 / (width * height)));
      const w = Math.max(1, Math.round(width * ratio));
      const h = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      ctx.setTransform(w / width, 0, 0, h / height, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const next: Target[] = [];
      const dt = previous ? Math.max(0, Math.min(50, now - previous)) : 16;
      previous = now;
      const reducedMotion = media?.matches ?? false;
      ctx.save();
      try {
        controls.current.draw({
          ctx, width, height, now, dt, reducedMotion,
          light: document.documentElement.dataset.theme === 'light',
          hover: keyboard ?? hover ?? null,
          invalidate,
          ease: (key, target, duration = 300) =>
            motion.step(key, target, dt, reducedMotion ? 0 : duration, invalidate),
          sprite: engrave(ctx, image),
          hit(id, label, x, y, w, h, stroke) {
            if (w > 0 && h > 0 && x < width && y < height && x + w > 0 && y + h > 0) {
              next.push({ id, label, x, y, width: w, height: h, ...(stroke && { stroke }) });
            }
          },
        });
      } finally {
        ctx.restore();
        motion.finish();
      }
      const focused = describe(next);
      if (focused) {
        ctx.save();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#69efdf';
        ctx.shadowColor = '#001a1e';
        ctx.shadowBlur = 4;
        ctx.beginPath();
        ctx.roundRect(focused.x - 2, focused.y - 2, focused.width + 4, focused.height + 4, 6);
        ctx.stroke();
        ctx.restore();
      }
    }

    function target(e: PointerEvent) {
      const rect = canvas.getBoundingClientRect();
      return pick(targets, (e.clientX - rect.left) * width / rect.width,
        (e.clientY - rect.top) * height / rect.height, e.pointerType === 'touch' ? 9 : 0);
    }
    function point(id?: string) {
      if (hover !== id || keyboard !== undefined) {
        keyboard = undefined;
        hover = id;
        invalidate();
      }
      canvas.style.cursor = id ? 'pointer' : controls.current.onDrag ? 'grab' : '';
    }
    canvas.addEventListener('pointerdown', e => {
      if (press || !e.isPrimary || e.button !== 0) return;
      const id = target(e)?.id;
      press = { pointer: e.pointerId, x: e.clientX, y: e.clientY, id, moved: false };
      canvas.setPointerCapture(e.pointerId);
      root.focus({ preventScroll: true });
      point(id);
    }, events);
    canvas.addEventListener('pointermove', e => {
      if (!press) return point(target(e)?.id);
      if (press.pointer !== e.pointerId) return;
      const dx = e.clientX - press.x;
      const dy = e.clientY - press.y;
      if (!press.moved && Math.hypot(dx, dy) < 5) return;
      press.moved = true;
      press.x = e.clientX;
      press.y = e.clientY;
      point();
      if (controls.current.onDrag) {
        canvas.style.cursor = 'grabbing';
        controls.current.onDrag(dx, dy);
        invalidate();
      }
    }, events);
    canvas.addEventListener('pointerup', e => {
      if (!press || e.pointerId !== press.pointer) return;
      const { id, moved } = press;
      press = undefined;
      point(e.pointerType === 'touch' ? undefined : target(e)?.id);
      // Use the object under the initial press even if the camera has coasted.
      if (!moved && id !== undefined && targets.some(t => t.id === id)) {
        controls.current.onPick?.(id);
        invalidate();
      }
    }, events);
    canvas.addEventListener('pointerleave', () => { if (!press) point(); }, events);
    canvas.addEventListener('lostpointercapture', e => {
      if (press?.pointer === e.pointerId) {
        press = undefined;
        point();
      }
    }, events);
    root.addEventListener('focus', () => {
      if (!press) highlight(controls.current.selectedId ?? targets[0]?.id);
    }, events);
    root.addEventListener('blur', () => highlight(), events);
    root.addEventListener('keydown', e => {
      if (e.altKey || e.metaKey || e.ctrlKey) return;
      const { onBack, onPick, selectedId } = controls.current;
      if (e.key === 'Escape' && onBack) {
        if (!e.repeat) onBack();
      } else if (e.key === 'Enter' || e.key === ' ') {
        const current = targets.find(t => t.id === (keyboard ?? selectedId)) ?? targets[0];
        if (!current || !onPick) return;
        if (!e.repeat) onPick(current.id);
      } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
        if (!targets.length) return;
        highlight(navigate(targets, keyboard ?? selectedId ?? undefined, e.key)?.id);
      } else return;
      e.preventDefault();
      e.stopPropagation();
      invalidate();
    }, events);

    const resize = new ResizeObserver(entries => {
      const rect = entries[0]!.contentRect;
      width = rect.width;
      height = rect.height;
      invalidate();
    });
    resize.observe(canvas);
    const theme = new MutationObserver(invalidate);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-contrast'] });
    const visibility = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      visible = entries.at(-1)?.isIntersecting ?? visible;
      invalidate();
    });
    visibility?.observe(canvas);
    window.addEventListener('resize', invalidate, events);
    document.addEventListener('visibilitychange', invalidate, events);
    media?.addEventListener('change', invalidate, events);
    image.addEventListener('load', invalidate, events);
    document.fonts?.addEventListener('loadingdone', invalidate, events);
    canvas.addEventListener('contextrestored', invalidate, events);
    return () => {
      abort.abort();
      resize.disconnect();
      visibility?.disconnect();
      theme.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [prefix]);
  return (
    <div role={props.onPick ? 'listbox' : 'img'} aria-label={label} tabIndex={props.onPick ? 0 : undefined}
      aria-description={props.onPick ? 'Move with arrows or step through every item with Page Up and Page Down. Enter selects.' : undefined}
      className={'relative h-full w-full min-w-0 min-h-0 ' + (className ?? '')} style={style}>
      <canvas aria-hidden="true" ref={canvasRef} className="block h-full w-full select-none" style={{ touchAction }} />
      <div ref={choicesRef} role="none" className="sr-only" />
    </div>
  );
}
