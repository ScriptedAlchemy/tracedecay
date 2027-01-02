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
    status: 'request', word: 'Needs you', requests: 1 }]);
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

it('raises the label of the thread behind when two stand at one door', () => {
  const viewport = document.createElement('div'), canvas = document.createElement('canvas');
  viewport.className = 'td-town-viewport';
  viewport.append(canvas);
  Object.defineProperties(canvas, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } });
  const labels = (['gate', 'file-0'] as const).map(role => {
    const label = document.createElement('button');
    label.dataset.character = role;
    Object.defineProperties(label, { offsetWidth: { value: 120 }, offsetHeight: { value: 50 } });
    viewport.append(label);
    return label;
  });
  const scene = new Scene(), cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  const visit = { key: 'door', path: 'a.ts', scope: 'work', at: 1, reason: 'Last edit' };
  cast.update((['gate', 'file-0'] as const).map(role => ({ role, name: role, actorId: role, threadId: role, active: true, status: 'active', word: 'Working', requests: 0, visit })));
  const [front, behind] = scene.children.filter(part => part.userData.visit);
  front!.position.set(0, 0, -3);
  behind!.position.set(.3, .2, -4);
  cast.labels(canvas, new OrthographicCamera(-5, 5, 5, -5, .1, 10));
  expect(labels[0]!.style.top).not.toContain('calc');
  expect(labels[1]!.style.top).toMatch(/^calc\(.*% - \d.*px\)$/);
  // A second resident can push a label up into a navigation button that neither initially covered.
  const sign = document.createElement('div'), projects = document.createElement('button');
  sign.className = 'td-walk-sign';
  sign.append(projects);
  viewport.append(sign);
  const frontBottom = parseFloat(labels[0]!.style.top) * canvas.clientHeight / 100;
  const before = labels[1]!.style.top;
  projects.getBoundingClientRect = () => new DOMRect(470, frontBottom - 137, 100, 44);
  cast.labels(canvas, new OrthographicCamera(-5, 5, 5, -5, .1, 10));
  expect(labels[1]!.hidden).toBe(false);
  expect(labels[1]!.style.top).not.toBe(before);
  expect(labels[0]!.hidden).toBe(false);
  sign.remove();
  cast.labels(canvas, new OrthographicCamera(-5, 5, 5, -5, .1, 10));
  expect(labels[1]!.style.top).toBe(before);
  expect(labels[1]!.hidden).toBe(false);
  // A file card, or the note of what the player just sent, hides a name that would lie on it.
  for (const name of ['td-coast-card', 'td-walk-action', 'td-symbol-open', 'td-walk-enter', 'td-walk-dock', 'td-walk-views']) {
    const panel = document.createElement('section');
    panel.className = name;
    panel.getBoundingClientRect = () => ({ left: 300, bottom: 800, width: 400, height: 800 }) as DOMRect;
    viewport.append(panel);
    cast.labels(canvas, new OrthographicCamera(-5, 5, 5, -5, .1, 10));
    expect(labels.map(label => label.hidden), name).toEqual([true, true]);
    panel.remove();
    cast.labels(canvas, new OrthographicCamera(-5, 5, 5, -5, .1, 10));
    expect(labels.map(label => label.hidden)).toEqual([false, false]);
  }
  dispose(scene);
});
