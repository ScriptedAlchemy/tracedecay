import { OrthographicCamera, Scene } from 'three';
import { expect, it } from 'vitest';
import { dispose, group } from './models.ts';
import { springTraveller } from './springCast.ts';
import { walkCharacters } from './walkCharacters.ts';

it('projects an actionable gate label next to the persistent canvas slot and hides it inside', () => {
  const viewport = document.createElement('div');
  viewport.className = 'td-town-viewport';
  const slot = document.createElement('div');
  const canvas = document.createElement('canvas');
  slot.append(canvas);
  const label = document.createElement('button');
  label.dataset.character = 'gate';
  viewport.append(slot, label);
  const scene = new Scene();
  const camera = new OrthographicCamera(-5, 5, 5, -5, .1, 10);
  const cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  cast.update([{ role: 'gate', name: 'Pip', actorId: 'pip', threadId: 'worker', active: false,
    status: 'request', requests: 1 }]);
  cast.gate!.position.set(1, 0, -3);
  cast.labels(canvas, camera);
  expect(label.style.getPropertyValue('--character-x')).toBe('60cqi');
  expect(label.hidden).toBe(false);
  cast.labels(canvas, camera, true);
  expect(label.hidden).toBe(true);
  cast.gate!.position.x = -1;
  cast.labels(canvas, camera);
  expect(label.style.getPropertyValue('--character-x')).toBe('40cqi');
  expect(label.hidden).toBe(false);
  dispose(scene);
});
