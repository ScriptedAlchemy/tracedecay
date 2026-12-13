import { expect, it } from 'vitest';
import { assignSlots } from '../layout.ts';
import { assignDistricts, streets, type Districts } from './residents.ts';

function agent(id: string) {
  return {
    actor: {
      id,
      name: id,
      link: 'root' as const,
      provider: 'codex',
      parentId: null,
      status: 'running',
      startedAt: null,
      endedAt: null,
    },
    active: [],
    requests: 0,
  };
}
it('keeps a resident in the same place through arrivals, disappearances and resume', () => {
  const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map(agent);
  const first = assignSlots(
    'project',
    rows.map((r) => r.actor.id),
    new Map(),
  );
  const next = assignSlots('project', ['0'], first);
  const guests = [agent('0'), ...rows.slice(1).reverse()];
  const street = streets(guests, next);
  expect(street[0]?.map((r) => [r.actor.id, r.place])).toEqual([
    ['b', 1],
    ['c', 2],
    ['d', 3],
  ]);
  expect(street[1]?.map((r) => [r.actor.id, r.place])).toEqual([
    ['e', 0],
    ['f', 1],
    ['0', 2],
  ]);
  expect(streets([agent('a'), ...guests], next)[0]?.[0]).toMatchObject({ actor: { id: 'a' }, place: 0 });
  expect(streets([agent('f')], next)).toHaveLength(1);
});
it('bounds rendering while retaining the whole roster and distinct operation and request counts', () => {
  const ids = Array.from({ length: 200 }, (_, i) => String(i));
  const roster = ids.map(agent);
  const calls = ['Read', 'Build'].map((label) => ({
    id: label,
    actorId: '99',
    kind: 'tool',
    label,
    status: 'running',
  }));
  const pages = streets(
    [...roster.slice(0, 99), { ...agent('99'), requests: 1, active: calls }, ...roster.slice(100)],
    assignSlots('project', ids, new Map()),
  );
  expect(pages).toHaveLength(50);
  expect(pages.every((rows) => new Set(rows.map((r) => r.place)).size === 4)).toBe(true);
  expect(pages.flat().find((r) => r.actor.id === '99')).toMatchObject({ requests: 1, active: calls });
});

it('keeps the neighboring squad on its lot when thirty workers join and depart', () => {
  const row = (id: string, parentId: string | null = null) => ({
    ...agent(id),
    actor: { ...agent(id).actor, parentId, link: parentId ? ('linked' as const) : ('root' as const) },
  });
  const original = [row('a'), row('aa', 'a'), row('b'), row('bb', 'b')];
  const busy = [...original, ...Array.from({ length: 29 }, (_, i) => row('extra' + i, 'a'))];
  let slots: ReadonlyMap<string, number> = new Map();
  let areas: Districts = new Map();
  for (const people of [original, busy, original, busy.slice().reverse()]) {
    slots = assignSlots(
      'project',
      people.map((p) => p.actor.id),
      slots,
    );
    areas = assignDistricts(
      people.map((p) => p.actor),
      areas,
    );
    const pages = streets(people, slots, areas);
    expect(pages.flat().find((r) => r.actor.id === 'bb')).toMatchObject({ place: 1, lot: 1, district: 'b' });
    expect(pages.filter((s) => s[0]?.district === 'a')).toHaveLength(people.length === 4 ? 1 : 8);
  }
});
it('lets a new delegate join a reserved home district and moves only the changed checkout', () => {
  const first = agent('a').actor;
  const root = { ...first, checkout: { id: 'one', name: 'First', branch: null } };
  const guest = { ...agent('child').actor, parentId: 'a', link: 'linked' as const };
  const neighbor = agent('b').actor;
  const old = assignDistricts([root, neighbor], new Map());
  const joined = assignDistricts([guest, neighbor, root], old);
  expect(joined.get(guest.id)?.district).toBe(old.get(root.id)?.district);
  expect(joined.get(root.id)).toEqual(old.get(root.id));
  const moved = assignDistricts(
    [{ ...root, checkout: { ...root.checkout, id: 'two' } }, guest, neighbor],
    joined,
  );
  expect(moved.get(root.id)?.district).not.toBe(joined.get(root.id)?.district);
  expect(moved.get(neighbor.id)).toEqual(old.get(neighbor.id));
  expect(moved.get(guest.id)).toEqual(joined.get(guest.id));
});

it.each([10, 50, 200])('recycles expired lots through rolling %i-agent snapshots and checkout moves', size => {
  const steady = agent('steady').actor;
  let districts: Districts = new Map();
  const capacity = Math.max(32, size) + size + 5;
  for (let round = 0; round < 100; round++) {
    const moved = { ...agent('moving').actor, checkout: { id: `branch-${round}`, name: 'Checkout', branch: 'main' } };
    const guests = Array.from({ length: size - 2 }, (_, i) => ({
      ...agent(`guest:${round}:${i}`).actor,
      checkout: { id: `checkout-${i}`, name: 'Checkout', branch: 'main' },
    }));
    const earlier = districts.get(steady.id);
    districts = assignDistricts([steady, moved, ...guests], districts);
    if (earlier) expect(districts.get(steady.id)).toBe(earlier);
    expect(districts.size).toBeLessThanOrEqual(capacity);
    expect(Math.max(...Array.from(districts.values(), ({ lot }) => lot))).toBeLessThan(capacity);
  }
});
