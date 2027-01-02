import { afterEach, expect, it, vi } from 'vitest';
import { worldStill } from './worldStill.ts';

const picture = 'data:image/jpeg;base64,AAAA';
afterEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function world() {
  const slot = document.createElement('div'), canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 800;
  slot.append(canvas);
  document.body.append(slot);
  return { slot, canvas };
}
/** A browser's 2D canvas. jsdom has none. */
function pens() {
  const drawn: unknown[][] = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() =>
    ({ drawImage: (...args: unknown[]) => { drawn.push(args); } }) as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(picture);
  return drawn;
}

it('keeps the frame under the one canvas, as an image, and for the next visit to the same place', () => {
  const drawn = pens();
  const { slot, canvas } = world();
  const still = worldStill(canvas, 'library');
  const image = slot.querySelector('img')!;
  // Nothing was ever drawn here, so there is nothing to show.
  expect(image.hidden).toBe(true);
  expect(slot.querySelectorAll('canvas')).toHaveLength(1);
  expect(image.nextElementSibling).toBe(canvas);

  still.keep();
  expect(drawn).toEqual([[canvas, 0, 0, 640, 400]]);
  expect(image.hidden).toBe(false);
  expect(image.src).toBe(picture);
  // The stylesheet shows a copy of this visit's frame only while the canvas is hidden.
  expect(image.dataset.live).toBe('');
  // One copy in two seconds, however many frames are drawn.
  still.keep();
  expect(drawn).toHaveLength(1);
  still.close();
  expect(slot.querySelector('img')).toBeNull();

  const again = world();
  worldStill(again.canvas, 'library');
  expect(again.slot.querySelector('img')!.src).toBe(picture);
  // Nothing of this visit is drawn yet, so the session's picture stands in.
  expect(again.slot.querySelector('img')!.dataset.live).toBeUndefined();
  const elsewhere = world();
  worldStill(elsewhere.canvas, 'other');
  expect(elsewhere.slot.querySelector('img')!.hidden).toBe(true);
});

it('keeps the last picture when no frame can be copied or stored', () => {
  const { slot, canvas } = world();
  sessionStorage.setItem('tracedecay.world.still:library', picture);
  const still = worldStill(canvas, 'library');
  // No 2D canvas, as in a browser that refuses one.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  still.keep();
  expect(slot.querySelector('img')!.src).toBe(picture);
  // A canvas without a size has drawn nothing.
  pens();
  canvas.width = 0;
  vi.spyOn(performance, 'now').mockReturnValue(1e9);
  still.keep();
  expect(slot.querySelector('img')!.src).toBe(picture);
  // Anything else in storage is not a picture of the world.
  sessionStorage.setItem('tracedecay.world.still:other', 'javascript:alert(1)');
  const other = world();
  worldStill(other.canvas, 'other');
  expect(other.slot.querySelector('img')!.hidden).toBe(true);
  expect(other.slot.querySelector('img')!.getAttribute('src')).toBeNull();
});
