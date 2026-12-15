import * as T from 'three';
import { buildingCharacter } from './buildingCharacter.ts';
import { squadHash } from '../layout.ts';
import { avenue, laneBend, streetHeight, streetStyle, type DistrictSite } from './coastalDistrict.ts';
import type { WorldRoute } from './worldmap.ts';
import { ball, batch, beam, box, dispose, group, panel, point, shape, v } from './models.ts';
import { streetKit, type Facades, type StreetKit } from './streetKit.ts';
import { fileFacade } from './streetHouse.ts';
import { brush } from './paint.ts';
import { meadowClump } from './vegetation.ts';
import { flag } from './fileStreet.ts';
import { streetTerrain, type MapBounds } from './streetTerrain.ts';

const graphemes = typeof Intl.Segmenter === 'function' && new Intl.Segmenter();
function letters(text: string) {
  const name = text.normalize().replace(/\s+/gu, ' ').trim() || '…';
  return graphemes ? Array.from(graphemes.segment(name), part => part.segment) : Array.from(name);
}

function fit(text: string[], site: DistrictSite, suffix = '') {
  const limit = (site.warning ? 15 : 18) - suffix.length;
  if (text.length <= limit) return text.join('') + suffix;
  const head = Math.floor(limit / 2);
  const tail = limit - head - 1;
  return text.slice(0, head).join('') + '…' + text.slice(-tail).join('') + suffix;
}

// Resolve signs against the whole survey, before distance culling. The HUD and
// navigation keep the unabridged address even when two paths look identical.
export function streetSigns(sites: Iterable<DistrictSite>) {
  const groups = new Map<string, DistrictSite[]>();
  const signs = new Map<string, string>();
  for (const site of sites) {
    if (site.facade) continue;
    const name = site.project?.label ?? site.label.split('/').at(-1)!;
    const title = fit(letters(name), site);
    const group = groups.get(title) ?? [];
    group.push(site);
    groups.set(title, group);
    signs.set(site.key, title);
  }
  const taken = new Set(groups.keys());
  // Different basename groups can compete for the same shortened path.
  for (const basename of [...groups.keys()].sort()) {
    const group = groups.get(basename)!;
    if (group.length < 2) continue;
    // Move the differing part of a shared prefix into view. Repeated basenames
    // can then show their parent folder, or the project when it differs.
    const paths = group.map(site => site.region?.entry.path ?? site.label);
    const qualify = new Set(paths).size !== paths.length;
    const rows = group.map((site, i) => ({ site, text: letters(qualify ? site.label : paths[i]!) }))
      .sort((a, b) => a.site.key < b.site.key ? -1 : a.site.key > b.site.key ? 1 : 0);
    const first = rows[0]!.text;
    let shared = 0;
    while (shared < first.length && rows.every(row => row.text[shared] === first[shared])) shared++;
    const identical = rows.every(row => row.text.length === shared);
    const start = first[shared - 1] === '/' ? shared : shared - 2;
    let number = 1;
    for (const { site, text } of rows) {
      const visible = !identical && start > 1 ? ['…', ...text.slice(start)] : text;
      let title = fit(visible, site);
      while (taken.has(title)) title = fit(visible, site, ' · ' + number++);
      taken.add(title);
      signs.set(site.key, title);
    }
  }
  return signs;
}

function parcelSign(parent: T.Group, site: string, label: string, warning: boolean) {
  const plaque = group(parent, 0, 1.88, 1.85);
  plaque.name = 'directory-sign-' + site;
  // Reach the recessed timber posts either side of the center study.
  for (const side of [-1, 1]) box(plaque, '#70412b', side * .64, .1, -.59, .075, .08, 1.21);
  box(plaque, '#6f4935', 0, 0, 0, 1.72, 0.40, 0.055);
  if (typeof document === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 144;
  const ink = canvas.getContext('2d');
  if (!ink) return;
  ink.fillStyle = '#402923';
  ink.fillRect(0, 0, canvas.width, canvas.height);
  ink.strokeStyle = warning ? '#ffc156' : '#d6aa6e';
  ink.lineWidth = 6;
  ink.strokeRect(12, 12, 616, 120);
  ink.fillStyle = '#ffedc8';
  ink.textAlign = 'center';
  ink.textBaseline = 'middle';
  ink.font = 'bold 76px Georgia, serif';
  if (warning) {
    ink.fillStyle = '#ffc156';
    ink.beginPath();
    ink.moveTo(78, 24);
    ink.lineTo(130, 115);
    ink.lineTo(26, 115);
    ink.fill();
    ink.fillStyle = '#402923';
    ink.fillText('!', 78, 85);
    ink.fillStyle = '#ffedc8';
  }
  const width = warning ? 464 : 580;
  const size = Math.max(54, Math.min(76, Math.floor(76 * width / ink.measureText(label).width)));
  ink.font = 'bold ' + size + 'px Georgia, serif';
  ink.fillText(label, warning ? 376 : 320, 75, width);
  const paint = new T.CanvasTexture(canvas);
  paint.colorSpace = T.SRGBColorSpace;
  paint.anisotropy = 4;
  panel(plaque, new T.MeshBasicMaterial({ map: paint }), 0, 0, 0.03, 1.68, 0.378);
}

const leaf = new T.OctahedronGeometry(1);
leaf.userData.shared = true;

// Grow flowering trellises above the existing planters, inside the parcel.
// A folder's surveyed size sets their height. Only scoped code links light lamps.
function frontage(house: T.Group, site: DistrictSite) {
  const entry = site.entry ?? site.region?.entry;
  if (!entry) return;
  const tiers = entry.folder ? Math.min(5, 1 + Math.floor(Math.log2(Math.max(1, entry.files)) / 2)) : 0;
  const lamps = site.entry ? Math.min(4, site.linkedPlots ?? 0) : 0;
  for (const side of [-1, 1]) {
    const count = Math.floor((lamps + Number(side > 0)) / 2);
    if (!tiers && !count) continue;
    const x = side * 1.46;
    const height = Math.max(.64 + tiers * .27, count ? 1.45 : 0);
    box(house, '#68412c', x, height / 2, 1.86, .072, height, .072);
    for (let i = 0; i < tiers; i++) {
      const y = .64 + i * .27;
      box(house, '#955930', x, y, 1.86, .76, .05, .06);
      for (let j = -2; j <= 2; j++) {
        const xx = x + .15 * j;
        const top = y + .05 * Math.sin(i * 4 + j);
        for (const tilt of [-1, 1]) {
          const blade = shape(house, leaf, tilt < 0 ? '#356839' : '#81a53c',
            xx + .06 * tilt, top + .04, 1.92, .126, .055, .067);
          blade.rotation.z = tilt * (.6 + .24 * Math.sin(i + j));
        }
        if ((i + j) % 2) continue;
        for (let k = 0; k < 7; k++) {
          const width = .065 - .006 * k;
          shape(house, leaf, ['#fff1e7', '#dc8fca', '#b55898'][k % 3]!,
            xx + Math.cos(k * 2.4) * width, top - .029 * k, 2.01 + Math.sin(k * 2.4) * width,
            width, .052, width);
        }
      }
    }
    if (!count) continue;
    const rail = group(house, x, height, 1.94);
    rail.name = 'code-lanterns';
    box(rail, '#51342a', 0, 0, 0, .84, .07, .27);
    for (let i = 0; i < count; i++) {
      const lamp = group(rail, (i - (count - 1) / 2) * .4, .19, .04);
      lamp.name = 'linked-doorstep';
      box(lamp, '#925622', 0, -.13, 0, .24, .055, .24);
      box(lamp, '!#67e7ff', 0, 0, 0, .18, .22, .18);
      box(lamp, '#234862', 0, .13, 0, .25, .06, .25);
      for (const edge of [-1, 1]) box(lamp, '#503729', edge * .093, 0, .09, .02, .22, .02);
      point(lamp, '#28536d', 0, .21, 0, .163, .13);
      ball(lamp, '#e59c44', 0, .29, 0, .038);
    }
  }
}

function parcel(parent: T.Object3D, site: DistrictSite, seed: number, title?: string) {
  const { key, x, y, lane, side } = site;
  const stamp = seed ^ squadHash(key);
  const house = group(parent, x, y, lane + laneBend(x) + side * 3.74);
  house.name = key;
  if (side > 0) house.rotation.y = Math.PI;
  const style = streetStyle(site);
  if (title !== undefined) parcelSign(house, key, title, !!site.warning);
  const random = brush(stamp);
  const timber = random() < .48;
  for (const sign of [-1, 1]) {
    const tub = group(house, sign * 1.46, 0, 1.73);
    const height = .2 + random() * .1;
    box(tub, timber ? '#875035' : '#ad9076', 0, height / 2, 0, .76, height, .42);
    box(tub, timber ? '#b27449' : '#d6b998', 0, height, 0, .81, .065, .47);
    box(tub, '#57372a', 0, height + .034, 0, .69, .025, .36);
    for (const x of [-.28, .28]) {
      box(tub, timber ? '#453b39' : '#927361', x, height / 2, .212, .045, height, .025);
    }
    for (let i = -1; i <= 1; i++) {
      const plant = meadowClump(tub, Math.floor(random() * 0x100000000));
      plant.position.set(i * .216, height + .025, (random() - .5) * .11);
      plant.scale.setScalar(.72 + random() * .54);
      plant.rotation.y = random() * Math.PI;
    }
  }
  frontage(house, site);
  if (site.profile) buildingCharacter(house, site.profile);
  batch(house);
  if (site.entry?.changed) batch(flag(house, site.entry.changed, { x: 1.24, z: 2.26, scale: 0.78 }));
  let building: T.Object3D | undefined;
  let detailed = false;
  const entry = site.entry ?? site.region?.entry;
  return {
    site, title,
    file: entry && !entry.folder,
    furnish(facades: Facades, model?: T.Group) {
      if (building && detailed === !!model) return false;
      building?.removeFromParent();
      detailed = !!model;
      building = model ? fileFacade(model, style, stamp) : facades(style);
      house.add(building);
      return true;
    },
    close() {
      building?.removeFromParent();
      dispose(house);
    },
  };
}

export function conduits(parent: T.Group, sites: readonly DistrictSite[], links: readonly WorldRoute[]) {
  const byPath = new Map(sites.flatMap(site => site.entry ? [[site.entry.path, site] as const] : []));
  for (const link of links) {
    const a = byPath.get(link.from), b = byPath.get(link.to);
    if (!a || !b) continue;
    const route = group(parent);
    route.name = link.id;
    const bends = [v(a.x, a.y, a.z)];
    function along(site: DistrictSite, from: number, to: number) {
      const count = Math.max(1, Math.ceil(Math.abs(to - from)));
      for (let i = 0; i <= count; i++) {
        const x = T.MathUtils.lerp(from, to, i / count);
        bends.push(v(x, site.y, site.lane + laneBend(x)));
      }
    }
    if (a.lane !== b.lane) {
      along(a, a.x, avenue);
      if (Math.min(a.lane, b.lane) < 106 && Math.max(a.lane, b.lane) > 106)
        bends.push(v(avenue, streetHeight(106), 106));
      along(b, avenue, b.x);
    } else along(a, a.x, b.x);
    bends.push(v(b.x, b.y, b.z));
    for (const [i, bend] of bends.entries()) {
      bend.y += 0.012;
      const previous = bends[i - 1];
      if (previous && !previous.equals(bend)) beam(route, '#d39136', previous, bend, 0.028);
      ball(route, '!#ffe29e', bend.x, bend.y, bend.z, 0.066, 0.032, 0.066);
    }
  }
  batch(parent);
}

export function coastalStreets(scene: T.Scene, seed: number, paving: T.Material, ready?: (available: boolean) => void,
  shared?: StreetKit) {
  const homes = new Map<string, ReturnType<typeof parcel>>();
  const kit = shared ?? streetKit();
  let facades = kit.current;
  let loading = false;
  let released = false;
  let furnishing = false;
  const nearby = new Set<string>();
  async function loadHouse() {
    furnishing = true;
    const model = await kit.loadHouse();
    if (released || !facades) return;
    if (model) for (const key of nearby) homes.get(key)?.furnish(facades, model);
    if (nearby.size) ready?.(!!model);
  }
  async function load() {
    loading = true;
    const models = await kit.load();
    if (released) return;
    facades = models;
    if (models) for (const [key, home] of homes) home.furnish(models, nearby.has(key) ? kit.house : undefined);
    ready?.(!!models);
  }
  function clear() {
    for (const home of homes.values()) home.close();
    homes.clear();
  }
  const plots = new Map<string, DistrictSite>();
  let signs = new Map<string, string>();
  const ground = streetTerrain(scene, seed, paving);
  let pipes: T.Group | undefined;
  let routes: readonly WorldRoute[] = [];
  let layout = '', visible = '', focus = '';
  paving.userData.shared = true;
  return {
    release() {
      released = true;
      if (pipes) dispose(pipes);
      clear();
      ground.clear();
      if (!shared) kit.close();
      paving.userData.shared = false;
    },
    update(sites: readonly DistrictSite[], links: readonly WorldRoute[]) {
      const next = JSON.stringify(sites);
      if (next !== layout) {
        layout = next;
        plots.clear();
        const lanes = new Map<number, number>();
        for (const site of sites) {
          // Only the unsigned, public building shell may remain at departure.
          // A newly admitted address always owns its own plot.
          if (!site.facade || !sites.some(s => !s.facade && s.x === site.x && s.z === site.z))
            plots.set(site.key, site);
          lanes.set(site.lane, Math.min(lanes.get(site.lane) ?? 0, site.x));
        }
        signs = streetSigns(plots.values());
        // Opening a folder appends real doors to the same street. Keep the
        // mounted neighbors, but retire withdrawn or changed signs immediately.
        for (const [key, home] of homes) {
          const nextSite = plots.get(key);
          if (signs.get(key) === home.title &&
            (nextSite === home.site || JSON.stringify(nextSite) === JSON.stringify(home.site))) continue;
          home.close();
          homes.delete(key);
        }
        ground.update(lanes);
        visible = '';
      }
      routes = links;
      focus = '';
    },
    focus(at: T.Vector3, path: string, overview?: MapBounds) {
      let changed = ground.focus(at.z, overview);
      const cell = [Math.round(at.x / 2), Math.round(at.z / 2),
        overview?.center.x, overview?.center.z, overview?.radius].join(',');
      if (visible !== cell) {
        visible = cell;
        nearby.clear();
        for (const site of plots.values()) {
          if (site.facade && path !== site.key && !homes.has(site.key)) continue;
          let model = homes.get(site.key);
          const range = Math.hypot(at.x - site.x, at.z - site.z);
          const mapped = overview && Math.hypot(overview.center.x - site.x, overview.center.z - site.z) <= overview.radius + 5;
          if ((range < 23 || mapped) && !model) {
            model = parcel(scene, site, seed, signs.get(site.key));
            homes.set(site.key, model);
            if (!facades && !loading) void load();
            changed = true;
          } else if (model && range > 31 && !mapped) {
            model.close();
            homes.delete(site.key);
            changed = true;
            continue;
          }
          if (!model) continue;
          // A map pan may be many terraces away from the retained walker.
          // Only the immediate neighbors of either point need furnished bays.
          const close = model.file && (range < 7.5 || (overview && overview.radius < 26 &&
            Math.hypot(overview.center.x - site.x, overview.center.z - site.z) < 7.5));
          if (close) nearby.add(site.key);
          if (facades && model.furnish(facades, close ? kit.house : undefined)) changed = true;
        }
        if (nearby.size && !kit.house && !furnishing) void loadHouse();
      }
      if (focus !== path) {
        if (plots.get(focus)?.facade) {
          homes.get(focus)?.close();
          homes.delete(focus);
        }
        focus = path;
        if (pipes) dispose(pipes);
        const source = plots.get(path)?.entry?.path;
        const links = routes.filter(route => route.from === source || route.to === source);
        pipes = links.length ? group(scene) : undefined;
        if (pipes) conduits(pipes, [...plots.values()], links);
        changed = true;
      }
      return changed;
    },
  };
}
