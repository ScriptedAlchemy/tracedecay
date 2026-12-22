import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { districtSurvey, parcelLand, streetDoors, type DistrictSurvey } from '../../../../../scripts/bramblewick-index/districts.mjs';
import { avenueOffset, avenuePitch, laneSpacing } from './avenue.ts';
import { districtRoute, laneBend, regionStreet, setback, terraceBend } from './coastalDistrict.ts';
import { landCoast, landRows, type LandClaim } from './landClaims.ts';
import sample from './placementSample.json';
import { bandSpan, laneZ, sharedRegions, shoreLane } from './worldPlan.ts';

// People learn where a file stands. This project was laid out once, under the
// first layout, and every later release has to lay it out the same. When this
// test fails, saved places would move: give the new rules a new `layout`
// number for land that is claimed from then on, and leave this sample alone.

const files = (folder: string, count: number, name = 'f') => Array.from({ length: count }, (_, i) => folder + '/' + name + i + '.ts');
const key = (path: string) => createHash('sha256').update(path).digest('hex');
/** The survey as storage returns it. */
function reopened(survey: DistrictSurvey) {
  const { parcels, streets, gone, closed, freed, peak, hills, next } = survey;
  const named = <T,>(rows: ReadonlyMap<string, T>) => [...rows].map(([path, value]): [string, T] => [key(path), value]);
  const left = JSON.parse(JSON.stringify({ parcels: named(parcels), streets: named(streets), gone: [...gone], closed: [...closed], freed, peak, hills, next }));
  return { ...left, keyed: true as const, parcels: new Map(left.parcels), streets: new Map(left.streets), gone: new Map(left.gone), closed: new Map(left.closed) };
}

const small = ['README.md', '.gitignore', 'package.json', 'libs/one/a.ts', 'libs/two/b.ts', ...files('src', 30), ...files('src/web/views', 14), '.github/ci.yml'];
const large = [...small, ...Array.from({ length: 14 }, (_, i) => files('packages/p' + i, 40 + i * 9).concat('packages/p' + i + '/package.json', files('packages/p' + i + '/src', 60 + i * 95))).flat(),
  ...files('huge', 5000), ...files('kernel/mm', 190)];
/** Each step lists the files a reader finds. Folders grow, empty, return and gain files of their own. */
const steps: Record<string, readonly string[][]> = {
  small: [small, small.filter(path => !path.startsWith('libs/one/')), [...small, 'libs/README.md', ...files('src/web', 5), ...files('docs', 90)],
    ...Array.from({ length: 9 }, (_, i) => [...small, ...files('build' + i, 260), 'build' + i + '/go.mod']), [...small, ...files('src/web/views', 700)],
    [...small, 'libs/README.md', ...files('src/web/views', 1500)]],
  large: [large, [...large.filter((path, i) => !path.startsWith('packages/p3/') && i % 11), ...files('src/web', 900), ...files('packages/p1/src', 1500, 'g')], large],
};

const fixed = (value: number) => Number(value.toFixed(4)) + 0;
/** Every door, gate and road of a project, as the world draws them. */
function layOut(name: string) {
  const coast = landCoast();
  let survey: DistrictSurvey | undefined, claim: LandClaim | undefined;
  for (const [i, paths] of steps[name]!.entries()) {
    survey = districtSurvey(paths, { ...(survey && { previous: i % 2 ? reopened(survey) : survey }), key });
    coast.adopt(name, claim = coast.propose(name, paths.length, i));
    while (landRows(claim.land) < survey.next) coast.adopt(name, claim = coast.propose(name, paths.length, i, true));
  }
  const { parcels, entrances, posts, hills, next } = survey!, table = sharedRegions([[name, claim!]]);
  const listed = [...parcels].map(([path, parcel]) => ({ path, parcel, folder: false, files: 1, changed: 0, extension: '' }));
  const folders = [...entrances].filter(([path]) => path).map(([path, entrance]) => ({ path, entrance, folder: true, files: 1, changed: 0, extension: '' }));
  const sites = regionStreet({ id: name, label: name, group: '' }, 't', [...listed, ...folders], table, 0, false, { hills });
  const doors = sites.map(site => [site.region!.entry.path, site.gateway ? 'gate' : 'door', site.side, ...[site.x, site.y, site.z, districtRoute(site).length].map(fixed)])
    .sort(([a], [b]) => a! < b! ? -1 : 1);
  const gates = [...entrances].map(([path, entrance]) => [path, entrance.path, entrance.row]).sort(([a], [b]) => a! < b! ? -1 : 1);
  const lots = [...parcels].map(([path, parcel]) => [path, Math.floor(parcelLand(parcel).slot / streetDoors), parcelLand(parcel).slot % streetDoors, parcelLand(parcel).square ?? null])
    .sort(([a], [b]) => a! < b! ? -1 : 1);
  const some = <T,>(rows: T[]) => rows.filter((_, i) => !(i % Math.ceil(rows.length / 24)));
  return JSON.parse(JSON.stringify({ files: parcels.size, rows: next, claim: claim!.land, hills, posts: [...posts], gates: some(gates), lots: some(lots), doors: some(doors),
    // The lists above show where a change begins. The digest covers every file and folder.
    all: createHash('sha256').update(JSON.stringify([gates, lots, doors])).digest('hex') }));
}

it.each(['small', 'large'] as const)('lays the %s sample project out exactly as the first release did', name => {
  expect(layOut(name)).toEqual(sample[name]);
});

it('bends every avenue and lane exactly as the first release did', () => {
  const avenues = Array.from({ length: 40 }, (_, i) => fixed(avenueOffset(laneZ(0) + i * laneSpacing * 1.7)));
  const lanes = Array.from({ length: 14 }, (_, column) => [0, 9, 13].flatMap(index => [-6, -17, -30].map(x => {
    const lane = laneZ(index);
    return fixed(laneBend(avenueOffset(lane) + column * avenuePitch + x, lane));
  })));
  expect({ avenues, lanes }).toEqual(sample.bends);
});

it('leaves room for a house behind every door on either bank of a creek', () => {
  const least = [Infinity, Infinity];
  for (let band = 2; band < 12; band++) for (let column = 0; column < 40; column++) for (const side of [-1, 1] as const) {
    // The last lane of a block backs on the creek, and so do the homes on the shore lane across it.
    const lane = laneZ(band * bandSpan) - (side > 0 ? laneSpacing : 0);
    for (let door = 0; door < 6; door++) {
      const x = avenueOffset(lane) + column * avenuePitch - 6.4 - 5.9 * door, z = laneBend(x, lane) + side * setback({ x, lane, side });
      for (const dx of [-2, 0, 2]) least[side > 0 ? 1 : 0] = Math.min(least[side > 0 ? 1 : 0]!, side * (side * 8.8 + terraceBend(x + dx, lane, side * 8.8) - z));
    }
  }
  // Shipped walls reach 3.4 behind the doorstep.
  for (const room of least) expect(room).toBeGreaterThan(3.4);
});
