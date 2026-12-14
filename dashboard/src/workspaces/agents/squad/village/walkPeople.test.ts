import { Group, Scene } from 'three';
import { expect, it } from 'vitest';
import { journeys } from './journeys.ts';
import { dispose, group, v } from './models.ts';
import type { Resident } from './residents.ts';
import { walkCharacters } from './walkCharacters.ts';
import { walkPeople } from './walkPeople.ts';

function row(id: string, threadId?: string, requests = 0): Resident {
  return {
    actor: {
      id, ...(threadId && { threadId }), name: id, provider: 'test', link: 'root', parentId: null,
      status: null, startedAt: null, endedAt: null,
    },
    place: 0, active: [], requests,
  };
}

it('leaves every position empty without an owning thread, even for active or waiting nodes', () => {
  const missing = row('detached', undefined, 1);
  expect(walkPeople(undefined, [], [])).toEqual([]);
  expect(walkPeople(missing, [missing], [missing])).toEqual([]);
});

it('assigns one role per thread and keeps the workshop tied to its own evidence', () => {
  const lead = row('lead', 't-1');
  const a = row('anne', 't-2');
  const b = row('bee', 't-3');
  const request = row('review', 't-4', 2);
  const roster = walkPeople(lead, [b, lead, a], [a, b, lead, row('other', 't-5'), request]);
  expect(roster.map(({ role, threadId }) => [role, threadId])).toEqual([
    ['traveller', 't-1'], ['fox', 't-2'], ['rabbit', 't-3'], ['gate', 't-4'],
  ]);
  expect(walkPeople(lead, [a, b], [request])).toEqual(roster);
  expect(walkPeople(lead, [row('alias', 't-1')], [lead])).toHaveLength(1);
  expect(walkPeople(undefined, [], [b]).map(p => p.role)).toEqual(['gate']);
});

it('removes character meshes when evidence disappears and changes the owner on replacement', () => {
  const scene = new Scene();
  const stall = new Group();
  scene.add(stall);
  const cast = walkCharacters(scene, () => ({ actor: group(scene), height: 1 }), 1,
    () => ({ actor: group(stall), height: 1 }));
  const a = row('a', 't-a');
  const b = row('b', 't-b');
  const c = row('c', 't-c');
  cast.update(walkPeople(a, [b], [c]));
  expect(cast.traveller?.actor.userData.threadId).toBe('t-a');
  expect(stall.children.map(o => o.userData.threadId)).toEqual(['t-b']);
  expect(cast.gate?.userData.threadId).toBe('t-c');
  cast.update(walkPeople(undefined, [c], []));
  expect(stall.children.map(o => o.userData.threadId)).toEqual(['t-c']);
  expect(scene.children).toEqual([stall]);
  cast.update([]);
  expect(stall.children).toHaveLength(0);
  dispose(scene);
});

it('keeps one operator rig through activity changes and retires it when its thread leaves', () => {
  const scene = new Scene();
  const cast = walkCharacters(scene, () => ({ actor: group(scene), height: 1 }), 0.55);
  const lead = row('lead', 'a');
  cast.update(walkPeople(lead, [lead], [lead], 'focused'));
  const player = cast.traveller!.actor;
  expect(player.name).toBe('operator');
  expect(player.userData.threadId).toBe('a');
  expect(cast.update(walkPeople(lead, [], [], 'repository'))).toBe(true);
  expect(cast.traveller!.actor).toBe(player);
  expect(player.getObjectByName('foldout-map')?.visible).toBe(true);
  expect(cast.update(walkPeople(lead, [], [], 'repository'))).toBe(false);
  expect(scene.children).toEqual([player]);
  cast.update(walkPeople(undefined, [], [], 'focused'));
  expect(scene.children).toEqual([]);
});

it('renders an ordinary flower when an issue loses its sole verified gardener', () => {
  const scene = new Scene();
  const port = journeys(scene);
  const item = { kind: 'issue' as const, id: 'issue', key: '#1', scope: 'project', title: 'Garden' };
  const gardener = row('a', 'thread-a').actor;
  function garden(residents: typeof gardener[]) {
    const work = new Map([[item.id, { item, residents }]]);
    const homes = new Map(residents.map(actor => [actor.id, v()]));
    return port.update(work, null, null, homes, [v()], 0, true).get(item.id)!.root;
  }
  const linked = garden([gardener]);
  expect(linked.getObjectByName('garden-spirit')).toBeDefined();
  expect(linked.userData.threadId).toBe('thread-a');
  for (const owners of [[row('a').actor], [gardener, row('b', 'thread-b').actor], []]) {
    const flower = garden(owners);
    expect(flower.getObjectByName('blossom')).toBeDefined();
    expect(flower.getObjectByName('garden-spirit')).toBeUndefined();
    expect(flower.userData.threadId).toBeUndefined();
  }
  dispose(scene);
});
