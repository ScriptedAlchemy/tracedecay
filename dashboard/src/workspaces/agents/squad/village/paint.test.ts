import { expect, it, vi } from 'vitest';
import { brush, paper } from './paint.ts';

it('keeps grain in the brush sequence and leaves alpha unchanged', () => {
  const data = new Uint8ClampedArray([0, 1, 255, 96, 252, 127, 4, 255, 24, 18, 40, 0]);
  const pixels = { data };
  const context = { getImageData: () => pixels, putImageData: vi.fn() };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  try {
    const random = brush(182);
    const paint = paper(3, 1, 182);
    expect(paint.random()).toBe(random());
    const expected = data.slice();
    for (let p = 0; p < expected.length; p += 4) {
      const noise = (random() + random() - 1) * 21;
      for (let i = p; i < p + 3; i++) expected[i] = expected[i]! + noise;
    }
    paint.finish(21).dispose();
    expect(context.putImageData).toHaveBeenCalledWith({ data: expected }, 0, 0);
    expect(paint.random()).toBe(random());
  } finally {
    vi.unstubAllGlobals();
  }
});
