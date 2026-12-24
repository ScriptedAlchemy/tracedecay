import { Group, Scene } from 'three';
import { expect, it } from 'vitest';
import { coastalResidents } from './coastalResidents.ts';
import { dispose, group, v } from './models.ts';
import type { Resident } from './residents.ts';
import { walkCharacters } from './walkCharacters.ts';
import { springTraveller } from './springCast.ts';
import { takeSpots } from './streetRooms.ts';
import { residentStatus, walkPeople } from './walkPeople.ts';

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

it('prioritizes live evidence at the gate and leaves missing status unknown', () => {
  const base = row('friend', 't');
  const withStatus = (status: string) => ({ ...base, actor: { ...base.actor, id: status, threadId: status, status } });
  const running = withStatus('running');
  const failed = withStatus('failed');
  const waiting = withStatus('waiting');
  const pending = { ...failed, requests: 1 };
  expect([base, running, failed, waiting, withStatus('completed'), withStatus('idle'), pending].map(residentStatus))
    .toEqual(['unknown', 'active', 'failed', 'waiting', 'complete', 'idle', 'request']);
  expect(walkPeople(undefined, [failed, running], [running, failed]).map(p => [p.actorId, p.role]))
    .toEqual([['running', 'fox'], ['failed', 'gate']]);
  expect(walkPeople(undefined, [running, pending], [pending]).filter(p => p.actorId === 'failed'))
    .toEqual([expect.objectContaining({ role: 'gate', status: 'request' })]);
});

it('moves the same resident from the market to a verified gate, replacing stale props in place', () => {
  const scene = new Scene();
  const stall = group(scene);
  const cast = walkCharacters(scene, springTraveller(group(scene)), .32, stall);
  const helper = row('helper', 'thread');
  const active = { ...helper, actor: { ...helper.actor, status: 'running' } };
  const failed = { ...helper, actor: { ...helper.actor, status: 'failed' } };
  cast.update(walkPeople(undefined, [helper], []));
  const figure = stall.children[0]!;
  const visible = (name: string) => figure.getObjectByName(name)!.visible;
  expect(visible('task')).toBe(false);
  cast.update(walkPeople(undefined, [active], [active]));
  expect(stall.children).toHaveLength(0);
  expect(cast.gate).toBe(figure);
  expect(visible('task')).toBe(true);
  cast.update(walkPeople(undefined, [], [failed]));
  expect(visible('task')).toBe(false);
  expect(visible('failed')).toBe(true);
  cast.update(walkPeople(undefined, [], [{ ...failed, requests: 2 }]));
  expect(cast.gate).toBe(figure);
  expect(visible('failed')).toBe(false);
  expect(visible('signal')).toBe(true);
  cast.showLive(false);
  expect(cast.positions.size).toBe(0);
  expect(figure.visible).toBe(false);
  cast.showLive(true);
  expect([...cast.positions.keys()]).toEqual(['helper']);
  cast.update([]);
  expect(figure.parent).toBeNull();
  dispose(scene);
});

it('shares bodies between the map and street without merging identical thread names across checkouts', () => {
  const parent = new Group();
  const residents = coastalResidents(parent);
  const lead = row('lead', 'same');
  const alias = row('alias', 'same', 1);
  const other = { ...lead, actor: { ...lead.actor, id: 'other', checkout: { id: 'worktree', branch: 'main', name: 'Other' } } };
  const missing = row('unowned', undefined, 2);
  const rows = [lead, alias, other, missing];
  const positions = new Map(rows.map(({ actor }, i) => [actor.id, v(i * 10, 0, 0)]));
  const gates = new Map([...positions].map(([id, at]) => [id, { at, facing: 0 }]));
  const bodies = () => {
    const ids: string[] = [];
    parent.traverse(part => { if (part.userData.threadId) ids.push(part.userData.actorId); });
    return ids;
  };
  expect(walkPeople(lead, [other, alias], []).map(p => p.actorId)).toEqual(['lead', 'other']);
  residents.update(rows, positions, null, false, true);
  residents.draw(rows, gates, new Map(), null, new Set(), 0, true);
  expect(bodies()).toEqual(['alias', 'other']);
  expect(parent.getObjectByName('signal')?.visible).toBe(true);
  // The lead is walking and outside the streamed crop. Its aliased home
  // must still suppress its body while the other worktree keeps its own.
  residents.draw([alias, other], gates, new Map([['lead', v()]]), null, new Set(), 0, true);
  expect(bodies()).toEqual(['other']);
  residents.update([], new Map(), null, false, true);
  residents.draw([], new Map(), new Map(), null, new Set(), 0, true);
  expect(bodies()).toEqual([]);
  dispose(parent);
});

it('removes character meshes when evidence disappears and changes the owner on replacement', () => {
  const scene = new Scene();
  const stall = new Group();
  scene.add(stall);
  const player = springTraveller(group(scene));
  const cast = walkCharacters(scene, player, 1, stall);
  const a = row('a', 't-a');
  const b = row('b', 't-b');
  const c = row('c', 't-c');
  cast.update(walkPeople(a, [b], [c]));
  expect(player.actor.userData.threadId).toBe('t-a');
  expect(stall.children.map(o => o.userData.threadId)).toEqual(['t-b']);
  expect(cast.gate?.userData.threadId).toBe('t-c');
  cast.update(walkPeople(undefined, [c], []));
  expect(stall.children.map(o => o.userData.threadId)).toEqual(['t-c']);
  expect(scene.children).toEqual([stall, player.actor.parent]);
  expect(player.actor.userData).toEqual({});
  cast.update([]);
  expect(stall.children).toHaveLength(0);
  dispose(scene);
});

it('keeps one operator rig through activity changes and clears its identity when its thread leaves', () => {
  const scene = new Scene();
  const visitor = springTraveller(group(scene));
  const cast = walkCharacters(scene, visitor, 0.55);
  const lead = row('lead', 'a');
  cast.update(walkPeople(lead, [lead], [lead], 'focused'));
  const player = visitor.actor;
  expect(player.getObjectByName('operator')).toBeDefined();
  expect(player.userData.threadId).toBe('a');
  expect(cast.update(walkPeople(lead, [], [], 'repository'))).toBe(true);
  expect(scene.getObjectByName('actor')).toBe(player);
  expect(player.getObjectByName('foldout-map')?.visible).toBe(true);
  expect(cast.update(walkPeople(lead, [], [], 'repository'))).toBe(false);
  expect(scene.children).toEqual([player.parent]);
  cast.update(walkPeople(undefined, [], [], 'focused'));
  expect(scene.getObjectByName('actor')).toBe(player);
  expect(player.userData).toEqual({});
  expect(player.getObjectByName('foldout-map')!.visible).toBe(false);
  dispose(scene);
});

it('keeps an urgent gate request with its owner while a verified editor visits the workshop', () => {
  const reader = row('a', 't-a', 1);
  const editor = row('z', 't-z');
  const visitors = [reader, row('b', 't-b'), row('c', 't-c'), editor];
  const posts = visitors.map(person => ({ row: person,
    visit: { key: 'door', path: 'a.ts', scope: 's', at: 1, reason: person === editor ? 'Last edit' : 'Last read' } }));
  const scene = new Scene();
  const cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  const people = walkPeople(undefined, [], visitors, undefined, posts, ['z']);
  expect(people).toHaveLength(3);
  cast.update(people);
  const gate = cast.gate!;
  expect(gate.userData).toMatchObject({ threadId: 't-a', requests: 1 });
  expect(cast.enter('other', ['z'])).toEqual([]);
  expect(cast.enter('door', ['unknown'])).toEqual([]);
  const guest = cast.enter('door', ['z'])[0]!;
  expect(guest.userData.threadId).toBe('t-z');
  expect(gate.visible).toBe(false);
  guest.scale.setScalar(.1);
  expect(cast.enter('door')).toEqual([gate]);
  expect(guest.visible).toBe(false);
  expect(cast.enter('door', ['z'])[0]?.scale.x).toBe(.32);
  expect(cast.enter()).toEqual([]);
  expect(guest.visible).toBe(false);
  dispose(scene);
});

it('admits several verified editors in order and still puts a request first', () => {
  const visitors = [row('a', 't-a', 1), row('b', 't-b'), row('x', 't-x'), row('y', 't-y'), row('z', 't-z')];
  const posts = visitors.map(person => ({ row: person,
    visit: { key: 'door', path: 'a.ts', scope: 's', at: 1, reason: 'Last edit' } }));
  const scene = new Scene();
  const cast = walkCharacters(scene, springTraveller(group(scene)), .32);
  const inside = (ids: string[]) => cast.enter('door', ids).map(actor => actor.userData.actorId);
  cast.update(walkPeople(undefined, [], visitors, undefined, posts, ['z', 'y', 'x']));
  // One doorstep holds three. The request keeps its place, and the first two editors take the others.
  expect(cast.gate!.userData).toMatchObject({ actorId: 'a', requests: 1 });
  expect(inside(['z', 'y', 'x'])).toEqual(['z', 'y']);
  expect(cast.gate!.visible).toBe(false);
  expect(inside(['y'])).toEqual(['y']);
  expect(cast.enter('door')).toEqual([cast.gate]);
  // An editor with a request of its own is inside with the rest and still owns the gate.
  cast.update(walkPeople(undefined, [], visitors, undefined, posts, ['z', 'a']));
  expect(inside(['z', 'a'])).toEqual(['z', 'a']);
  expect(cast.gate!.userData.actorId).toBe('a');
  cast.update([]);
  dispose(scene);
});

it('does not give up a proven editor’s place at the door for a busier visitor', () => {
  const busy = row('a', 't-a');
  const working = { ...busy, actor: { ...busy.actor, status: 'running' } };
  const visitors = [working, row('x', 't-x'), row('y', 't-y'), row('z', 't-z')];
  const posts = visitors.map(person => ({ row: person,
    visit: { key: 'door', path: 'a.ts', scope: 's', at: 1, reason: 'Last edit' } }));
  const present = (attending: string[]) => walkPeople(undefined, [], visitors, undefined, posts, attending).map(p => p.actorId).sort();
  expect(present(['x', 'y', 'z'])).toEqual(['x', 'y', 'z']);
  expect(present([])).toContain('a');
});

it('keeps each editor at its own spot while others come and go', () => {
  const held: (string | undefined)[] = [];
  const spots = (...ids: string[]) => {
    takeSpots(held, ids, 3);
    return ids.map(id => held.indexOf(id));
  };
  expect(spots('a')).toEqual([0]);
  expect(spots('b', 'a')).toEqual([1, 0]);
  expect(spots('c', 'b', 'a')).toEqual([2, 1, 0]);
  // The first leaves. Nobody moves up, and the next newcomer takes the free spot.
  expect(spots('c', 'b')).toEqual([2, 1]);
  expect(spots('d', 'c', 'b')).toEqual([0, 2, 1]);
  // A new reading of the file withdraws every proof for a moment.
  expect(spots()).toEqual([]);
  expect(spots('b')).toEqual([1]);
  expect(spots('c', 'b', 'd')).toEqual([2, 1, 0]);
  expect(spots('e', 'c', 'b', 'd')).toEqual([-1, 2, 1, 0]);
});
