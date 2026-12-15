export type Target = {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  // Optional path for pointer picking. Keep one focus rect per object.
  stroke?: { points: readonly { x: number; y: number }[]; radius: number };
};

export function pick(targets: Target[], x: number, y: number, padding = 0) {
  let nearest: Target | undefined;
  let distance = padding * padding;
  for (let i = targets.length - 1; i >= 0; i--) {
    const t = targets[i]!;
    if (t.stroke) {
      const { points, radius } = t.stroke;
      for (let j = 1; j < points.length; j++) {
        const a = points[j - 1]!, b = points[j]!;
        if (x < Math.min(a.x, b.x) - radius - padding || x > Math.max(a.x, b.x) + radius + padding) continue;
        const vx = b.x - a.x, vy = b.y - a.y;
        const u = Math.min(1, Math.max(0, ((x - a.x) * vx + (y - a.y) * vy) / (vx * vx + vy * vy || 1)));
        const gap = Math.hypot(x - a.x - u * vx, y - a.y - u * vy) - radius;
        if (gap <= 0) return t;
        if (gap * gap < distance) {
          distance = gap * gap;
          nearest = t;
        }
      }
      continue;
    }
    const dx = Math.max(0, t.x - x, x - t.x - t.width);
    const dy = Math.max(0, t.y - y, y - t.y - t.height);
    if (!dx && !dy) return t;
    const d = dx * dx + dy * dy;
    if (d < distance) {
      distance = d;
      nearest = t;
    }
  }
  return nearest;
}

export function navigate(targets: Target[], current: string | undefined, key: string) {
  const index = targets.findIndex(t => t.id === current);
  const from = targets[index];
  if (key === 'End') return targets.at(-1);
  if (key === 'Home' || !from) return targets[0];
  if (key === 'PageDown') return targets[(index + 1) % targets.length];
  if (key === 'PageUp') return targets[(index + targets.length - 1) % targets.length];
  const horizontal = key === 'ArrowRight' || key === 'ArrowLeft';
  const sign = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
  let best = Infinity;
  let next: Target | undefined;
  for (const to of targets) {
    const dx = to.x - from.x + (to.width - from.width) / 2;
    const dy = to.y - from.y + (to.height - from.height) / 2;
    const ahead = (horizontal ? dx : dy) * sign;
    if (ahead <= 0) continue;
    const cross = horizontal ? dy : dx;
    const score = ahead + 2 * cross ** 2 / ahead;
    if (score < best) {
      best = score;
      next = to;
    }
  }
  // Overlapping projected objects can be unreachable by spatial movement alone.
  return next ?? targets[(index + targets.length + sign) % targets.length];
}

export class Motion {
  private values = new Map<string, number>();
  private used = new Set<string>();

  step(key: string, target: number, dt: number, duration: number, schedule: () => void) {
    if (this.used.has(key)) return this.values.get(key)!;
    this.used.add(key);
    const previous = this.values.get(key) ?? target;
    const delta = (previous - target) * (duration > 0 ? Math.exp(-5 * dt / duration) : 0);
    const value = Math.abs(delta) < 0.001 ? target : target + delta;
    if (value !== target) schedule();
    this.values.set(key, value);
    return value;
  }

  finish() {
    for (const key of this.values.keys()) {
      if (!this.used.has(key)) this.values.delete(key);
    }
    this.used.clear();
  }
}
