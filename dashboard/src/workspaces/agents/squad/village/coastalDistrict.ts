import { MathUtils, type PerspectiveCamera, Vector3 } from 'three';
import { parcelLand, type PackageSquare } from '../../../../../scripts/bramblewick-index/districts.mjs';
import type { Checkout, RepositoryEntry, RepositorySurvey, TravelPlace } from '../model.ts';
import type { HomeStyle } from './architecture.ts';
import type { WalkPose } from './walkRoad.ts';
import { folderLandmark } from './estateLayout.ts';
import { profileStyle, type BuildingProfile } from './buildingProfile.ts';
import { fileWorkshop } from './history.ts';
import { coastalCamera } from './coastalRoutes.ts';
import type { Look } from './springRoutes.ts';
import { townView } from './townView.ts';
import type { TownFacts } from './townFacts.ts';
import { avenueColumn, avenueHeight as streetHeight, avenuePitch, firstLane, laneSpacing } from './avenue.ts';
import { crossLane, estateOf, gateLot, homeParcel, laneOwner, nestingDepth, placeAt, rampRun, regionTable, shoreLane, terraceLane, terraceLift,
  type LaneSite, type RegionTable } from './worldPlan.ts';
import { avenue, avenueAt, avenueDistance, avenuePosition, avenueX, crossStreet, firstParcel, laneBend, parcelSpacing, rampHeight, rampLip, terrace } from './streetDistance.ts';

export { avenue, laneBend, laneSpacing, parcelSpacing, streetHeight };

export function terraceBend(x: number, lane: number, dz: number) {
  const other = lane + Math.sign(dz) * laneSpacing;
  return MathUtils.lerp(laneBend(x, lane), laneBend(x, other), Math.abs(dz) / laneSpacing);
}

export type DistrictSite = {
  key: string;
  label: string;
  x: number;
  y: number;
  z: number;
  lane: number;
  side: number;
  project?: TravelPlace;
  /** What a project's gate reports about it. */
  town?: TownFacts;
  // A visiting address must never join the active checkout's graph or file actions.
  region?: { project: TravelPlace; entry: RepositoryEntry };
  entry?: RepositoryEntry;
  home?: HomeGate;
  landing?: HomeGate;
  facade?: HomeStyle;
  warning?: boolean;
  linkedPlots?: number;
  /** The package square reserved on this door's street. */
  square?: PackageSquare;
  profile?: BuildingProfile;
};

export function streetStyle({ entry, home, landing, facade, region, profile }: DistrictSite) {
  entry ??= region?.entry;
  if (entry?.folder) return folderLandmark(entry).style;
  if (entry) return profile ? profileStyle(profile) : fileWorkshop(entry.path);
  return home?.style ?? landing?.style ?? facade ?? 'library';
}

export function departingLane(site: DistrictSite): DistrictSite {
  const { x, y, z, lane, side } = site;
  return { key: 'departure', x, y, z, lane, side, label: 'Connecting road', facade: streetStyle(site) };
}

export const surveySize = 12;
// Older readers issue page-local ordinals. New readers reserve a stable
// lot for every authorized path, including a folder before it is entered.
function address(entry: RepositoryEntry, fallback: number) {
  const parcel = entry.parcel;
  return parcel !== undefined && Number.isSafeInteger(parcel) && parcel >= 0 ? parcelLand(parcel) : { slot: fallback };
}

const parcelX = (slot: number) => firstParcel - parcelSpacing * Math.floor(slot % surveySize / 2);

// Vary opposing front gardens independently. Their positions depend on the
// reserved plot, so replacing a facade or changing a link never moves a gate.
export function setback({ x, lane, side }: Pick<DistrictSite, 'x' | 'lane' | 'side'>) {
  x -= avenueColumn(x, lane) * avenuePitch;
  return 3.375 + .575 * Math.sin(x * 1.73 + lane * .51 + side * 1.12);
}

function plot(slot: number, { lane, column }: LaneSite, lift = 0) {
  const side = slot % 2 ? 1 : -1;
  const x = parcelX(slot) + avenueX(lane) - avenue + column * avenuePitch;
  const z = lane + laneBend(x, lane) + side * setback({ x, lane, side });
  return { x, y: streetHeight(lane) + lift, z, lane, side };
}

/** Directory nesting raises a whole terrace; every door on it shares one owner. */
const entryLift = (entry: RepositoryEntry) => terraceLift(nestingDepth(entry.path));
/** The avenue a site's lane opens from. */
export const siteColumn = ({ x, lane }: Pick<DistrictSite, 'x' | 'lane'>) => avenueColumn(x, lane);
/** How far a site's terrace stands above the avenue where its lane joins. */
export const laneLift = (site: Pick<DistrictSite, 'y' | 'lane'>) => Math.max(0, site.y - streetHeight(site.lane));

// A raised terrace meets the avenue at the avenue's own height, then climbs a
// short cobbled ramp before the first parcel. Paving, soil, walking and
// picking all read this one profile.
export function laneFloor(x: number, lane: number, lift: number) {
  return streetHeight(lane) + rampHeight(avenueAt(x, lane) - x, lift);
}
/** The two creases of a ramp off the coast avenue. Meshes place vertices on them so no facet cuts a corner. */
export function rampCreases(lane: number) {
  const lip = avenueX(lane) - rampLip;
  return [lip - rampRun, lip] as const;
}

export type SquareGround = PackageSquare & { left: number; right: number; depth: number; outer: number };
/**
 * The level ground of a package square, in the x of its own avenue. It opens off the lane
 * between the foot of the ramp and the garden of the next occupied lot.
 * Terrain, paving, walking and picking all take their extent from here.
 */
export function squareGround(lane: number, square: PackageSquare): SquareGround {
  const outer = avenueX(lane) - avenue + parcelX(2 * (square.lots - 1));
  return { ...square, outer, left: outer - parcelSpacing / 2 + .35,
    right: rampCreases(lane)[0] - .15, depth: 7.2 };
}

export function streetClearance(x: number, z: number) {
  const distance = Math.max(parcelX(surveySize - 1) - x, x - avenue, firstLane - z);
  return 1 - MathUtils.smoothstep(distance, laneSpacing * 0.75, laneSpacing * 1.65);
}

export function matchesCheckout(
  value: RepositorySurvey | undefined,
  checkout: Pick<Checkout, 'id' | 'branch'> | undefined,
): value is RepositorySurvey {
  return !!value && !!checkout && value.checkoutId === checkout.id && value.branch === checkout.branch;
}

export type HomeGate = { id: string; label: string; style: HomeStyle; slot: number; kind?: 'landing' };

type Census = Pick<RepositorySurvey, 'entries' | 'checkoutId' | 'largest' | 'total'>;

/** One door, one key, whether its project is active or being visited. */
export function fileAddress(checkoutId: string, path: string) {
  return JSON.stringify(['path', checkoutId, path]);
}

export const gateAddress = (id: string) => JSON.stringify(['project', id]);

/** Whether a point on the road belongs to a project: its estate, or the lot of its gate. */
export function standsOn(table: RegionTable, id: string, { lane, x, side }: Pick<DistrictSite, 'lane' | 'x' | 'side'>) {
  const lot = gateLot(table, id);
  if (lot?.lane === lane) {
    const gate = plot(lot.parcel, lot);
    if (gate.x === x && gate.side === side) return true;
  }
  const estate = table.land.get(id);
  return !!estate && !!laneOwner([[id, estate]], placeAt(x, lane));
}

/** Every caller that sees the same registry must agree on one region table. */
export const placeTable = (projects: readonly Pick<TravelPlace, 'id'>[], previous?: RegionTable) =>
  regionTable(projects.map(project => project.id), previous);

export function districtPlaces(projects: readonly TravelPlace[], census?: Census, offset = 0, homes: HomeGate[] = [],
  table: RegionTable = placeTable(projects), active?: string) {
  const places: DistrictSite[] = [];
  const local = estateOf(table, active);
  function place(slot: number, lane: LaneSite | undefined, key: string, label: string,
    source: { project: TravelPlace } | { entry: RepositoryEntry } | { home: HomeGate }, lift = 0, square?: PackageSquare) {
    if (lane === undefined) return;
    const site = 'home' in source && source.home.kind === 'landing' ? { landing: source.home } : source;
    places.push({ key, label, ...site, ...plot(slot, lane, lift), ...(square && { square }) });
  }
  if (census) {
    const add = (entry: RepositoryEntry, fallback: number) => {
      const { slot, square } = address(entry, fallback);
      place(slot, terraceLane(local, Math.floor(slot / surveySize)),
        fileAddress(census.checkoutId, entry.path), entry.path, { entry }, entryLift(entry), square);
    };
    census.entries.forEach((entry, i) => add(entry, offset + i));
    for (const entry of census.largest) {
      const slot = entry.ordinal;
      if (slot === undefined || slot < 0 || slot >= census.total || slot >= offset && slot < offset + census.entries.length) continue;
      add(entry, slot);
    }
  }
  const names = new Set<string>(), duplicates = new Set<string>();
  for (const { label } of projects) {
    if (names.has(label)) duplicates.add(label);
    names.add(label);
  }
  for (const project of [...projects].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    const lot = gateLot(table, project.id);
    if (!lot) continue;
    const label = duplicates.has(project.label) ? [project.label, project.group, project.id].join(' · ') : project.label;
    place(lot.parcel, lot, gateAddress(project.id), 'Project · ' + label, { project });
  }
  for (const home of homes) {
    const { chunk, parcel } = homeParcel(home.slot);
    place(parcel, shoreLane(local, chunk), home.id, home.label, { home });
  }
  return places;
}

export function focusedGraphSample(census: Census, offset: number, path: string, table: RegionTable,
  active?: string): readonly RepositoryEntry[] {
  const sites = districtPlaces([], census, offset, [], table, active);
  const gate = sites.find(site => site.entry?.path === path);
  if (!gate?.entry) return census.entries;

  const distance = (site: DistrictSite) => Math.hypot(site.x - gate.x, site.z - gate.z);
  const neighbors = sites.filter(site => site.entry && site.entry.path !== path)
    .sort((a, b) => distance(a) - distance(b))
    .slice(0, surveySize - 1);
  return [gate.entry, ...neighbors.map(site => site.entry!)];
}

export function regionStreet(project: TravelPlace, checkoutId: string, entries: readonly RepositoryEntry[],
  table: RegionTable, occupied: number, active = false): DistrictSite[] {
  // Survey pages are a transport boundary. A census parcel fixes the door;
  // older readers without one fill the next vacant doorstep of this region.
  const estate = active ? estateOf(table, project.id) : table.land.get(project.id);
  if (!estate) return [];
  return entries.flatMap((entry, index) => {
    const { slot, square } = address(entry, occupied + index);
    const lane = terraceLane(estate, Math.floor(slot / surveySize));
    if (lane === undefined) return [];
    return [{ key: fileAddress(checkoutId, entry.path),
      ...(active ? { label: entry.path, entry } : { label: project.label + ' · ' + entry.path, region: { project, entry } }),
      ...plot(slot, lane, entryLift(entry)), ...(square && { square }) }];
  });
}

// Every road begins at the quay and follows the coast avenue. A side avenue
// leaves it along the cross street of its band. A home on a cross street stands
// beside that approach, west of the avenue it belongs to.
function approach(site: DistrictSite) {
  const { x, lane } = site;
  const column = siteColumn(site), shift = column * avenuePitch;
  const lift = laneLift(site);
  const contour = terrace(lift);
  const turn = column ? crossLane(lane) : lane;
  const beside = column > 0 && turn === lane;
  const along = beside ? crossStreet.distance(x - avenueX(lane) - shift + avenuePitch) - crossStreet.length : 0;
  const across = column * crossStreet.length + along;
  const trunk = avenueDistance(turn);
  const fork = trunk + across + (column && !beside ? avenueDistance(lane) - avenueDistance(turn) : 0);
  const reach = beside ? 0 : contour.distance(avenueX(lane) + shift - x);
  return { column, shift, lift, contour, turn, beside, across, trunk, fork, reach };
}

/** How far two roads run together, from the quay. */
export function streetFork(a: DistrictSite, b: DistrictSite) {
  const p = approach(a), q = approach(b);
  if (p.turn !== q.turn) return Math.min(p.trunk, q.trunk) / 16;
  if (p.across !== q.across || p.beside || q.beside) return (p.trunk + Math.min(p.across, q.across)) / 16;
  return (Math.min(p.fork, q.fork) + (a.lane === b.lane ? Math.min(p.reach, q.reach) : 0)) / 16;
}

export function districtRoute(site: DistrictSite) {
  const { x, lane, side, key: path } = site;
  const { column, shift, lift, contour, turn, beside, across, trunk, fork, reach } = approach(site);
  const junction = avenueX(lane) + shift;
  const garden = fork + reach;
  const span = garden + setback(site);
  const length = span / 16;
  const near = (z: number) => Math.abs(z - lane) < laneSpacing / 2;
  const floor = (px: number, z: number) => px >= avenueX(z) + shift - rampLip ? streetHeight(z)
    : near(z) && px > junction - avenuePitch ? laneFloor(px, lane, lift) : streetHeight(column ? turn : z);
  function point(distance: number) {
    if (distance <= trunk) {
      const z = avenuePosition(distance);
      return new Vector3(avenueX(z), streetHeight(z), z);
    }
    if (distance >= garden) return new Vector3(x, site.y, site.z + side * (distance - span));
    if (distance <= trunk + across) {
      const streets = Math.min(Math.floor((distance - trunk) / crossStreet.length), column - 1);
      const px = avenueX(turn) + streets * avenuePitch + crossStreet.east(distance - trunk - streets * crossStreet.length);
      return new Vector3(px, streetHeight(turn), turn + laneBend(px, turn));
    }
    if (distance <= fork) {
      const z = avenuePosition(distance - across);
      return new Vector3(avenueX(z) + shift, streetHeight(z), z);
    }
    const px = junction - contour.parameter(distance - fork);
    return new Vector3(px, laneFloor(px, lane, lift), lane + laneBend(px, lane));
  }
  return {
    path, length, near: length, far: length, floor, site,
    /** The point underfoot, where streets load and release. */
    ground: (distance: number) => point(MathUtils.clamp(distance * 16, 0, span)),
    position(pose: WalkPose) {
      const distance = MathUtils.clamp(pose.distance * 16, 0, span);
      const at = point(distance);
      const direction = point(Math.min(span, distance + 0.9)).sub(point(Math.max(0, distance - 0.9))).normalize();
      at.x -= direction.z * pose.side * 16;
      at.z += direction.x * pose.side * 16;
      at.y = beside && distance < garden && distance > trunk ? streetHeight(lane) : floor(at.x, at.z);
      return { at, yaw: Math.atan2(direction.x, -direction.z), facing: Math.atan2(direction.x, direction.z) };
    },
  };
}

/** Whether a point is on a site's own terrace, past the turn from its avenue. */
export function onTerrace(site: Pick<DistrictSite, 'x' | 'lane'>, at: { x: number; z: number }) {
  const edge = avenueX(at.z) + siteColumn(site) * avenuePitch - .8;
  return at.x < edge && Math.abs(at.z - site.lane) < laneSpacing / 2 && at.x > edge - avenuePitch + 2;
}

export function streetCamera(site: DistrictSite, at: Vector3, yaw: number, aspect: number, look?: Look) {
  // The civic quay bends its camera around the harbor. Inland, every avenue
  // reads the same clear stretch of it, however far east the avenue stands.
  const offset = at.z > firstLane ? at.x : 0;
  const view = coastalCamera(offset ? new Vector3(0, at.y, at.z) : at, yaw, aspect, look);
  view.x += offset;
  if (!onTerrace(site, at)) return view;
  const laneEdge = avenueX(at.z) + siteColumn(site) * avenuePitch - .8;
  // Off-center walkers cross a small step from the ramp to the flat lane.
  // Ease the camera onto the terrace and into its narrower sight line together.
  const lane = MathUtils.smoothstep(laneEdge - at.x, 0, 1);
  if (lane < 1) view.y += (streetHeight(at.z) - at.y) * (1 - lane);
  const center = site.lane + laneBend(site.x, site.lane);
  const doorstep = MathUtils.smoothstep(site.x + 1 - at.x, 0, .5)
    * MathUtils.smoothstep((at.z - center) * site.side, 0, setback(site));
  const narrow = MathUtils.smoothstep(1.22 - aspect, 0, .76);
  // Approach the sign at a slight angle so the walker leaves the door visible.
  const angle = yaw + site.side * (.44 - narrow * .22) * doorstep + (look?.yaw ?? 0) * .55;
  const back = 3.26;
  const arrival = { x: at.x - Math.sin(angle) * back, y: at.y + 1.98, z: at.z + Math.cos(angle) * back,
    angle, pitch: -.025 - narrow * .26 + (look?.pitch ?? 0), fov: 72 + narrow * 28 };
  // Only a gate's own framing is fitted. Looking about must not zoom the lens.
  const gate = site.project && doorstep && !look ? townView(arrival, site, aspect) : arrival;
  const camera = {
    x: MathUtils.lerp(view.x, at.x - Math.sin(angle) * back, doorstep),
    y: MathUtils.lerp(view.y, at.y + 1.98, doorstep),
    z: MathUtils.lerp(view.z, at.z + Math.cos(angle) * back, doorstep),
    angle: MathUtils.lerp(view.angle, angle, doorstep),
    pitch: MathUtils.lerp(view.pitch, gate.pitch, doorstep),
    fov: MathUtils.lerp(view.fov, gate.fov, doorstep),
  };
  // The turn swings the camera behind the opposite sign before the walker
  // reaches the door. Keep the boom within the final gate's clear corridor.
  const drift = camera.z - center;
  // A pan can swing the boom into the next pair of houses on a bend.
  const clearance = Math.max(.62, 2.35 - Math.abs(laneBend(camera.x, site.lane) - laneBend(site.x, site.lane)));
  if (Math.abs(drift) > clearance) {
    const edge = center + Math.sign(drift) * clearance;
    const fraction = MathUtils.lerp(1, MathUtils.clamp((edge - at.z) / (camera.z - at.z), 0, 1), lane);
    camera.x = MathUtils.lerp(at.x, camera.x, fraction);
    camera.y = MathUtils.lerp(at.y + 1.04, camera.y, fraction);
    camera.z = MathUtils.lerp(camera.z, edge, lane);
    const halfHeight = Math.tan(MathUtils.degToRad(camera.fov) / 2);
    camera.fov = Math.min(105, 2 * MathUtils.radToDeg(Math.atan2(halfHeight, fraction)));
  }
  return { ...camera, lane: site.lane };
}

export function frameWalk(camera: PerspectiveCamera, ground: ReturnType<typeof coastalCamera> & { lane?: number },
  at: Vector3, lift: number) {
  const { x, y, z, angle, pitch, fov } = ground;
  camera.position.set(x, y, z);
  camera.rotation.set(pitch, -angle, 0, 'YXZ');
  camera.fov = fov;
  // The civic garden has a diagonal sight line beneath its canopy. Only
  // climb to the vertical tracking shot once the lens clears the quay.
  if (lift > 1) lift = 1 + (lift - 1) * MathUtils.smoothstep(at.z, 2, firstLane - 4);
  if (lift > 0) {
    // Lift above the eaves, then track down the open lane. Keep a diagonal
    // view across the quay and look along the terraces between the houses.
    const mix = MathUtils.lerp;
    const rise = MathUtils.smoothstep(lift, .02, 1);
    const pan = MathUtils.smoothstep(lift, .18, .94);
    const inward = MathUtils.smoothstep(lift, 0, .49);
    const street = MathUtils.smoothstep(at.z, 2, 9);
    const avenueView = MathUtils.smoothstep(at.x - avenueColumn(at.x, at.z) * avenuePitch, -5, avenue);
    // Track on the inside of the terrace. The outside line runs through
    // the oak above the stairs and the cherry canopy below the landing.
    const terrace = MathUtils.smoothstep(-at.z, 12, 16) * MathUtils.smoothstep(-at.x, .5, 3.5);
    const lateral = mix(3 + terrace * 1.7, 8.4, street);
    const back = mix(5.6 - terrace * 5, 1.05 + 2.5 * avenueView, street);
    const front = camera.getWorldDirection(new Vector3()).multiplyScalar(3.4).add(camera.position);
    const trackX = at.x + lateral * pan;
    // A straight offset from the walker can cut across the next spire as
    // the lane bends. Track the paving under the lens through each turn.
    const trackZ = ground.lane === undefined ? at.z + back * pan
      : mix(ground.lane + laneBend(trackX, ground.lane), at.z + back * pan, avenueView);
    camera.position.set(mix(x, trackX, inward) + terrace * (inward - pan) * 1.15,
      mix(y, at.y + mix(11.5, 8.6, street), rise),
      mix(z, trackZ, inward));
    camera.lookAt(front.lerp(at.clone().setY(at.y + .9), inward));
    camera.fov = mix(fov, camera.aspect < .85 ? 69 : 56, rise);
    // Continue lifting the same lens into a north-up tracking shot during
    // fast travel. Constrain the horizontal footprint to the streamed ground,
    // including a wide window at the last parcel on the western edge.
    if (lift > 1) {
      const high = MathUtils.smoothstep(lift, 1, 2);
      const height = 34;
      camera.position.lerp(at.clone().add(new Vector3(0, height, 3)), high);
      camera.lookAt(at.clone().setY(at.y + .9));
      const halfSpan = Math.min(20, 17 / camera.aspect);
      camera.fov = mix(camera.fov, MathUtils.radToDeg(2 * Math.atan(halfSpan / height)), high);
    }
  }
  camera.updateProjectionMatrix();
}
