import { expect, it } from 'vitest';
import { censusRows, estateEnd, landCoast, landRows, type LandClaim } from './landClaims.ts';
import { claimLand, regionTable, sharedRegions, type RegionTable } from './worldPlan.ts';

function seeded(seed: number) {
  return () => {
    seed = seed + 0x6d2b79f5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const shuffled = <V,>(rows: readonly V[], random: () => number) =>
  rows.map(row => [random(), row] as const).sort((a, b) => a[0] - b[0]).map(([, row]) => row);
const bandsOf = ({ land }: LandClaim) => land.flatMap(({ band, bands }) => Array.from({ length: bands }, (_, i) => band + i));
const drawn = ({ gates, land }: RegionTable) => JSON.stringify([[...gates].sort(), [...land].sort(([a], [b]) => a < b ? -1 : 1)]);

/** One host, driven the way its project workers drive it. Records are what storage would hold. */
function host() {
  let coast = landCoast();
  const records = new Map<string, { claim: LandClaim; mark: { gate: number; band: number } }>();
  let now = 0;
  return {
    records,
    settle(id: string, files: number, more = false) {
      const claim = coast.propose(id, files, ++now, more);
      coast.adopt(id, claim);
      records.set(id, { claim, mark: coast.mark });
      for (const [other, row] of records) records.set(other, { ...row, mark: coast.mark });
      return claim;
    },
    remove(id: string) { records.delete(id); },
    restart(order: readonly string[]) {
      coast = landCoast();
      for (const id of order) coast.adopt(id, records.get(id)!.claim, records.get(id)!.mark);
    },
  };
}

it('gives two devices one map through any order of reads, growth, removal and restart', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const random = seeded(seed), server = host();
    const files = new Map<string, number>(), history = new Map<string, LandClaim>();
    const everUsed = new Map<number, string>();
    for (let step = 0; step < 24; step++) {
      const listed = [...files.keys()];
      const id = random() < .55 || !listed.length ? `project-${seed}-${step}` : listed[Math.floor(random() * listed.length)]!;
      const kind = random();
      if (files.has(id) && kind < .2) {
        server.remove(id);
        files.delete(id);
        history.delete(id);
      } else {
        files.set(id, Math.max(files.get(id) ?? 0, Math.ceil(random() ** 4 * 45_000)));
        const claim = server.settle(id, files.get(id)!, kind > .85);
        expect(landRows(claim.land)).toBeGreaterThanOrEqual(censusRows(files.get(id)!));
        const before = history.get(id);
        // A settled place never moves. Growth only appends.
        if (before) {
          expect(claim.gate).toBe(before.gate);
          expect(claim.land.slice(0, before.land.length)).toEqual(before.land);
        }
        history.set(id, claim);
        for (const band of bandsOf(claim)) {
          // Not even land of a project removed long ago is given away.
          expect(everUsed.get(band) ?? id, `seed ${seed} band ${band}`).toBe(id);
          everUsed.set(band, id);
        }
      }
      if (random() < .15) {
        // Any surviving record remembers the whole coast. With none, nothing is left to protect.
        if (!server.records.size) everUsed.clear();
        server.restart(shuffled([...server.records.keys()], random));
      }
    }
    const claims = [...server.records].map(([id, { claim }]) => [id, claim] as const);
    const one = sharedRegions(shuffled(claims, random)), two = sharedRegions(shuffled(claims, random));
    expect(drawn(one)).toBe(drawn(two));
    expect(one.land.size).toBe(files.size);
    // A device that cannot open every project still places the others alike, and learns nothing of the rest.
    const partial = sharedRegions(claims.filter(() => random() < .6));
    for (const [id, land] of partial.land) {
      expect(land).toEqual(one.land.get(id));
      expect(partial.gates.get(id)).toBe(one.gates.get(id));
    }
  }
});

it('gives an uncounted project its gate at once and its land at the first census', () => {
  const coast = landCoast();
  const gate = coast.propose('dark', undefined, 1);
  coast.adopt('dark', gate);
  coast.adopt('lit', coast.propose('lit', 50, 2));
  expect(coast.propose('dark', undefined, 3)).toEqual(gate);
  const counted = coast.propose('dark', 50, 4);
  coast.adopt('dark', counted);
  expect(gate.land).toEqual([]);
  expect(counted).toMatchObject({ gate: gate.gate, settled: gate.settled });
  expect(counted.land).toHaveLength(1);
  expect(sharedRegions([['dark', counted], ['lit', coast.get('lit')!]]).land.size).toBe(2);
});

it('lets the earlier of two conflicting claims stand on every device', () => {
  const run = { band: 1, bands: 2, width: 3 };
  const early: LandClaim = { gate: 0, land: [run], settled: 5 };
  const late: LandClaim = { gate: 1, land: [{ ...run, band: 2 }], settled: 6 };
  for (const claims of [[['a', early], ['b', late]], [['b', late], ['a', early]]] as const) {
    const { gates, land } = sharedRegions(claims);
    expect([...land.keys()]).toEqual(['a']);
    expect(gates.has('b')).toBe(false);
  }
  const refused = sharedRegions([['a', early]], ['stale', 'a', 'gone']);
  expect(refused.gates).toEqual(sharedRegions([['a', early]], ['gone', 'stale']).gates);
  expect([refused.gates.get('a'), new Set(refused.gates.values()).size, refused.land.size]).toEqual([0, 3, 1]);
  const damaged = { gate: -1, land: [{ band: 0, bands: 1, width: 1 }], settled: 1 };
  expect(sharedRegions([['a', damaged]]).land.size).toBe(0);
  expect(sharedRegions([['a', { ...early, land: [run, run] }]]).land.size).toBe(0);
});

it('plans one coast from the registry alone when a host remembers nothing', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const random = seeded(seed);
    const ids = Array.from({ length: 1 + Math.floor(random() * 30) }, (_, i) => `p-${seed}-${i}`);
    const plan = (order: readonly string[]) => [...order].sort().reduce((at, id) => claimLand(at, id, 24), regionTable(order));
    expect(drawn(plan(ids))).toBe(drawn(plan(shuffled(ids, random))));
  }
});

it('keeps an estate roughly square however large its project', () => {
  for (const files of [1, 12, 400, 4300, 42_081, 100_000]) {
    const coast = landCoast();
    coast.adopt('a', coast.propose('a', files, 1));
    const [run] = coast.get('a')!.land;
    expect(coast.get('a')!.land).toHaveLength(1);
    const depth = run!.bands * 180, width = run!.width * 72;
    // The walk is two widths and one depth. Doubling the files must not double it.
    if (files > 100) expect(Math.max(depth / (2 * width), 2 * width / depth)).toBeLessThan(1.5);
    expect(estateEnd([run!])).toBe(1 + run!.bands);
    expect(landRows([run!])).toBeLessThanOrEqual(censusRows(files) * 1.2 + 24);
  }
});
