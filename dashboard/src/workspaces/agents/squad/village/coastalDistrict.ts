import { MathUtils, type PerspectiveCamera, Vector3 } from 'three';
import type { Checkout, RepositoryEntry, RepositorySurvey, TravelPlace } from '../model.ts';
import type { HomeStyle } from './architecture.ts';
import type { WalkPose } from './walkRoad.ts';
import { folderLandmark } from './estateLayout.ts';
import { profileStyle, type BuildingProfile } from './buildingProfile.ts';
import { fileWorkshop } from './history.ts';
import { coastalCamera } from './coastalRoutes.ts';
import type { Look } from './springRoutes.ts';

export type DistrictSite = {
  key: string;
  label: string;
  x: number;
  y: number;
  z: number;
  lane: number;
  side: number;
  project?: TravelPlace;
  // A visiting address must never join the active checkout's graph or file actions.
  region?: { project: TravelPlace; entry: RepositoryEntry };
  entry?: RepositoryEntry;
  home?: HomeGate;
  facade?: HomeStyle;
  warning?: boolean;
  linkedPlots?: number;
  profile?: BuildingProfile;
};

export function streetStyle({ entry, home, facade, region, profile }: DistrictSite) {
  entry ??= region?.entry;
  if (entry?.folder) return folderLandmark(entry).style;
  if (entry) return profile ? profileStyle(profile) : fileWorkshop(entry.path);
  return home?.style ?? facade ?? 'library';
}

export function departingLane(site: DistrictSite): DistrictSite {
  const { x, y, z, lane, side } = site;
  return { key: 'departure', x, y, z, lane, side, label: 'Connecting road', facade: streetStyle(site) };
}

export const surveySize = 12;
export const laneSpacing = 11;
export const avenue = -0.4;
export const turn = 1.7;
const laneEdge = avenue - 0.8;
const firstLane = 12;
const parcelX = (slot: number) => -4.6 - 5 * Math.floor(slot % surveySize / 2);

// A shared contour keeps adjacent terraces parallel, including streets
// streamed later. Leave the junction and first pair of doors level.
export function laneBend(x: number) {
  const run = MathUtils.clamp(parcelX(0) - x, 0, 25);
  return 1.48 * Math.sin(run * Math.PI / 13) * MathUtils.smoothstep(run, 0, 5);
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

export function streetHeight(z: number) {
  return MathUtils.clamp((z - 6) * 0.055, 0, 5.5);
}

export type HomeGate = { id: string; label: string; style: HomeStyle; slot: number };

type Census = Pick<RepositorySurvey, 'entries' | 'checkoutId' | 'largest' | 'total'>;

export function districtPlaces(projects: readonly TravelPlace[], census?: Census, offset = 0, homes: HomeGate[] = []) {
  const places: DistrictSite[] = [];
  function place(slot: number, key: string, label: string, source: { project: TravelPlace } | { entry: RepositoryEntry } | { home: HomeGate }) {
    const row = Math.floor(slot / surveySize) * 2 + Number(!('entry' in source));
    const lane = firstLane + laneSpacing * row;
    const side = slot % 2 ? 1 : -1;
    places.push({ key, label, ...source, x: parcelX(slot),
      lane, side, z: lane + laneBend(parcelX(slot)) + side * turn, y: streetHeight(lane) });
  }
  if (census) {
    const add = (entry: RepositoryEntry, slot: number) =>
      place(slot, JSON.stringify(['path', census.checkoutId, entry.path]), entry.path, { entry });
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
  const sorted = [...projects].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  sorted.forEach((project, slot) => {
    const label = duplicates.has(project.label) ? [project.label, project.group, project.id].join(' · ') : project.label;
    place(slot, JSON.stringify(['project', project.id]), 'Project · ' + label, { project });
  });
  // Reserve the next project lane for additional resident addresses.
  const firstHouse = Math.ceil(projects.length / surveySize) * surveySize;
  for (const home of homes) place(firstHouse + home.slot, home.id, home.label, { home });
  return places;
}

export function regionStreet(project: TravelPlace, checkoutId: string, entries: readonly RepositoryEntry[],
  firstRow: number, projectCount: number, occupied: number): DistrictSite[] {
  // Survey pages are a transport boundary. Fill the next vacant doorstep
  // in this project's lane before continuing on its next reserved terrace.
  return entries.map((entry, index) => {
    const slot = occupied + index;
    const row = firstRow + Math.floor(slot / surveySize) * projectCount;
    const lane = firstLane + laneSpacing * (2 * row + 1);
    const side = slot % 2 ? 1 : -1;
    return { key: JSON.stringify(['region', project.id, checkoutId, entry.path]),
      label: project.label + ' · ' + entry.path, region: { project, entry },
      x: parcelX(slot), lane, side, z: lane + laneBend(parcelX(slot)) + side * turn, y: streetHeight(lane) };
  });
}

export function streetFork(a: DistrictSite, b: DistrictSite) {
  const shared = a.lane === b.lane ? a.lane + avenue - Math.max(a.x, b.x) : Math.min(a.lane, b.lane);
  return shared / 16;
}

export function districtRoute(site: DistrictSite) {
  const { x, lane, side, key: path } = site;
  const span = lane + avenue - x + turn;
  const length = span / 16;
  const floor = (px: number, z: number) => px < laneEdge ? streetHeight(lane) : streetHeight(z);
  function point(distance: number) {
    const z = Math.min(distance, lane) + Math.max(0, distance - span + turn) * side;
    const px = avenue * MathUtils.smoothstep(distance, 0, 4) - MathUtils.clamp(distance - lane, 0, avenue - x);
    return new Vector3(px, floor(px, z), z + laneBend(px));
  }
  return {
    path, length, near: length, far: length, floor, site,
    position(pose: WalkPose) {
      const distance = MathUtils.clamp(pose.distance * 16, 0, span);
      const at = point(distance);
      const direction = point(Math.min(span, distance + 0.9)).sub(point(Math.max(0, distance - 0.9))).normalize();
      at.x -= direction.z * pose.side * 16;
      at.z += direction.x * pose.side * 16;
      at.y = floor(at.x, at.z);
      return { at, yaw: Math.atan2(direction.x, -direction.z), facing: Math.atan2(direction.x, direction.z) };
    },
  };
}

export function streetCamera(site: DistrictSite, at: Vector3, yaw: number, aspect: number, look?: Look) {
  const view = coastalCamera(at, yaw, aspect, look);
  if (at.x >= laneEdge) return view;
  // Off-center walkers cross a small step from the ramp to the flat lane.
  // Ease the camera onto the terrace and into its narrower sight line together.
  const lane = MathUtils.smoothstep(laneEdge - at.x, 0, 1);
  if (lane < 1) view.y += (streetHeight(at.z) - at.y) * (1 - lane);
  const center = site.lane + laneBend(site.x);
  const doorstep = MathUtils.smoothstep(site.x + 1 - at.x, 0, .5)
    * MathUtils.smoothstep((at.z - center) * site.side, 0, turn);
  const narrow = MathUtils.smoothstep(1.22 - aspect, 0, .76);
  // Approach the sign at a slight angle so the walker leaves the door visible.
  const angle = yaw + site.side * (.44 - narrow * .22) * doorstep + (look?.yaw ?? 0) * .55;
  const back = 3.26;
  const camera = {
    x: MathUtils.lerp(view.x, at.x - Math.sin(angle) * back, doorstep),
    y: MathUtils.lerp(view.y, at.y + 1.98, doorstep),
    z: MathUtils.lerp(view.z, at.z + Math.cos(angle) * back, doorstep),
    angle: MathUtils.lerp(view.angle, angle, doorstep),
    pitch: MathUtils.lerp(view.pitch, -.025 - narrow * .26 + (look?.pitch ?? 0), doorstep),
    fov: MathUtils.lerp(view.fov, 72 + narrow * 28, doorstep),
  };
  // The turn swings the camera behind the opposite sign before the walker
  // reaches the door. Keep the boom within the final gate's clear corridor.
  const offset = camera.z - center;
  // A pan can swing the boom into the next pair of houses on a bend.
  const clearance = Math.max(.62, back - turn - Math.abs(laneBend(camera.x) - laneBend(site.x)));
  if (Math.abs(offset) > clearance) {
    const edge = center + Math.sign(offset) * clearance;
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
  if (lift > 0) {
    // Lift above the eaves, then track down the open lane. Keep a diagonal
    // view across the quay and look along the terraces between the houses.
    const mix = MathUtils.lerp;
    const rise = MathUtils.smoothstep(lift, .02, 1);
    const pan = MathUtils.smoothstep(lift, .18, .94);
    const inward = MathUtils.smoothstep(lift, 0, .49);
    const street = MathUtils.smoothstep(at.z, 2, 9);
    const avenueView = MathUtils.smoothstep(at.x, -5, avenue);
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
      : mix(ground.lane + laneBend(trackX), at.z + back * pan, avenueView);
    camera.position.set(mix(x, trackX, inward) + terrace * (inward - pan) * 1.15,
      mix(y, at.y + mix(11.5, 8.6, street), rise),
      mix(z, trackZ, inward));
    camera.lookAt(front.lerp(at.clone().setY(at.y + .9), inward));
    camera.fov = mix(fov, camera.aspect < .85 ? 69 : 56, rise);
  }
  camera.updateProjectionMatrix();
}
