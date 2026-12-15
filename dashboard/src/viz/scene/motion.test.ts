import { describe, expect, it, vi } from 'vitest';
import { Motion, navigate, pick, type Target } from './motion';

const target = (id: string, x: number, y: number): Target =>
  ({ id, label: id, x, y, width: 20, height: 20 });

describe('Scene focus', () => {
  const a = target('a', 0, 100);
  const b = target('b', 80, 100);
  const c = target('c', 90, 130);
  const targets = [c, a, b];

  it('prefers the visible top object and never lets touch padding obscure a direct hit', () => {
    expect(pick([a, target('top', 10, 100)], 12, 115)?.id).toBe('top');
    expect(pick([a, target('near', 21, 100)], 19, 110, 9)?.id).toBe('a');
    expect(pick(targets, 21, 110)).toBeUndefined();
    expect(pick(targets, 21, 110, 9)).toBe(a);
    expect(pick(targets, 40, 110, 9)).toBeUndefined();
  });

  it('picks the bent thread along its length while keeping one keyboard stop', () => {
    const thread: Target = { ...target('thread', 30, 30), stroke: {
      points: [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 80, y: 80 }], radius: 4,
    } };
    expect(pick([thread], 8, 3)).toBe(thread);
    expect(pick([thread], 60, 40)).toBe(thread);
    expect(pick([thread], 40, 40)).toBeUndefined();
    expect(pick([thread], 85, 80, 9)).toBe(thread);
    expect(pick([thread, target('bead', 58, 38)], 60, 40)?.id).toBe('bead');
    expect(navigate([thread, b], thread.id, 'PageDown')).toBe(b);
  });

  it('can step to every object even when their projections coincide', () => {
    const overlap = target('overlap', a.x, a.y);
    const stack = [a, overlap, b];
    expect(navigate(stack, a.id, 'PageDown')).toBe(overlap);
    expect(navigate(stack, b.id, 'PageUp')).toBe(overlap);
    expect(navigate(stack, a.id, 'PageUp')).toBe(b);
    expect(navigate(stack, b.id, 'PageDown')).toBe(a);
  });

  it('uses geometry for direction and paint order for endpoints', () => {
    expect(navigate(targets, a.id, 'ArrowRight')).toBe(b);
    expect(navigate(targets, b.id, 'ArrowDown')).toBe(c);
    expect(navigate(targets, c.id, 'ArrowUp')).toBe(b);
    expect(navigate(targets, b.id, 'Home')).toBe(c);
    expect(navigate(targets, c.id, 'End')).toBe(b);
    expect(navigate([], b.id, 'ArrowRight')).toBeUndefined();
  });
});

describe('Scene motion', () => {
  it('settles without idle frames, reverses mid-flight and cuts for reduced motion', () => {
    const motion = new Motion();
    const draw = vi.fn();
    const step = (target: number, duration = 240) => {
      const value = motion.step('zoom', target, 16, duration, draw);
      motion.finish();
      return value;
    };
    expect(step(0)).toBe(0);
    expect(draw).not.toHaveBeenCalled();
    const half = step(1);
    expect(half).toBeGreaterThan(0);
    expect(step(0)).toBeLessThan(half);
    expect(step(1, 0)).toBe(1);
    for (let i = 0; i < 60; i++) step(3);
    draw.mockClear();
    expect(step(3)).toBe(3);
    expect(draw).not.toHaveBeenCalled();
    motion.finish();
    expect(step(8)).toBe(8);
  });
});
