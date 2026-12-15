import * as T from 'three';
import { squadHash } from '../layout.ts';
import { avenue, laneSpacing, streetHeight, streetStyle, type DistrictSite } from './coastalDistrict.ts';
import type { WorldRoute } from './worldmap.ts';
import { ball, batch, beam, box, dispose, group, panel, shape, v } from './models.ts';
import { streetKit, type Facades, type StreetKit } from './streetKit.ts';
import { flag } from './fileStreet.ts';
import { glowPost } from './springRiver.ts';

function parcelSign(parent: T.Group, site: string, label: string, warning: boolean) {
  const plaque = group(parent, 0, 1.88, 1.85);
  plaque.name = 'directory-sign-' + site;
  for (const side of [-1, 1]) box(plaque, '#70412b', side * 0.73, 0.1, -0.32, 0.075, 0.08, 0.68);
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
  const letters = Array.from(label);
  const name = letters.length > 30 ? letters.slice(0, 29).join('') + '…' : label;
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
  ink.fillText(name, warning ? 376 : 320, 75, warning ? 464 : 580);
  const paint = new T.CanvasTexture(canvas);
  paint.colorSpace = T.SRGBColorSpace;
  panel(plaque, new T.MeshBasicMaterial({ map: paint }), 0, 0, 0.03, 1.68, 0.378);
}

function parcel(parent: T.Object3D, site: DistrictSite, seed: number) {
  const { project, key, x, y, lane, side } = site;
  const stamp = seed ^ squadHash(key);
  const house = group(parent, x, y, lane + side * 3.74);
  house.name = key;
  if (side > 0) house.rotation.y = Math.PI;
  const style = streetStyle(site);
  if (!site.facade) parcelSign(house, key, project?.label ?? site.label.split('/').at(-1)!, !!site.warning);
  for (const sign of [-1, 1]) {
    box(house, '#a18c70', sign * 1.46, 0.13, 1.73, 0.74, 0.26, 0.48);
    for (let i = 0; i < 7; i++) {
      const x = sign * 1.46 + (i - 3) * 0.094;
      ball(house, i % 2 ? '#669244' : '#49714a', x, 0.31, 1.73, 0.14, 0.12, 0.17);
      ball(house, (stamp + i) % 2 ? '#ffd47a' : '#f98586', x, 0.4 + Math.sin(i) * 0.04, 1.79, 0.055);
    }
  }
  batch(house);
  if (site.entry?.changed) batch(flag(house, site.entry.changed, { x: 1.24, z: 2.26, scale: 0.78 }));
  let building: T.Object3D | undefined;
  return {
    furnish(facades: Facades) {
      building = facades(style);
      house.add(building);
    },
    close() {
      building?.removeFromParent();
      dispose(house);
    },
  };
}

export function terraces(parent: T.Group, lanes: ReadonlyMap<number, number>, paving: T.Material) {
  const last = Math.max(6, ...lanes.keys()) + 1.5;
  const paint = (width: number, length: number) => {
    const surface = new T.PlaneGeometry(width, length);
    const uv = surface.attributes.uv!;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * width / 20, uv.getY(i) * length / 32);
    return surface;
  };
  for (const [lane, left] of lanes) {
    const y = streetHeight(lane);
    const edge = avenue - 0.8;
    const width = edge - left + 2.75;
    const x = edge - width / 2;
    box(parent, '#8e8058', x, (y - 1.36) / 2, lane, width, y + 1.32, laneSpacing);
    shape(parent, paint(width, laneSpacing), paving, x, y, lane).rotation.x = -Math.PI / 2;
    for (let at = left - 2.28; at < edge - 0.7; at += 5) {
      for (const side of [-1, 1]) glowPost(parent, at, y, lane + side * 1.94, 1.14);
    }
  }
  for (const [from, to] of [[6, Math.min(106, last)], [106, last]] as const) {
    if (to <= from) continue;
    const rise = streetHeight(to) - streetHeight(from);
    const z = (to + from) / 2;
    const length = Math.hypot(to - from, rise);
    const slope = Math.atan2(rise, to - from);
    const ramp = group(parent, avenue + 0.18, streetHeight(z), z);
    ramp.rotation.x = -slope;
    shape(ramp, paint(1.96, length), paving, 0, 0, 0).rotation.x = -Math.PI / 2;
    box(ramp, '#907e67', 0, -0.72, 0, 1.96, 1.4, length);
    box(ramp, '#d9b98b', 0.91, 0.055, 0, 0.14, 0.11, length);
  }
  batch(parent);
}

export function conduits(parent: T.Group, sites: readonly DistrictSite[], links: readonly WorldRoute[]) {
  const byPath = new Map(sites.flatMap(site => site.entry ? [[site.entry.path, site] as const] : []));
  for (const link of links) {
    const a = byPath.get(link.from), b = byPath.get(link.to);
    if (!a || !b) continue;
    const route = group(parent);
    route.name = link.id;
    const bends = [v(a.x, a.y, a.z), v(a.x, a.y, a.lane)];
    if (a.lane !== b.lane) {
      bends.push(v(avenue, a.y, a.lane));
      if (Math.min(a.lane, b.lane) < 106 && Math.max(a.lane, b.lane) > 106)
        bends.push(v(avenue, streetHeight(106), 106));
      bends.push(v(avenue, b.y, b.lane));
    }
    bends.push(v(b.x, b.y, b.lane), v(b.x, b.y, b.z));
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
  async function load() {
    loading = true;
    const models = await kit.load();
    if (released) return;
    facades = models;
    if (models) for (const home of homes.values()) home.furnish(models);
    ready?.(!!models);
  }
  function clear() {
    for (const home of homes.values()) home.close();
    homes.clear();
  }
  const plots = new Map<string, DistrictSite>();
  let ground: T.Group | undefined;
  let pipes: T.Group | undefined;
  let routes: readonly WorldRoute[] = [];
  let layout = '', visible = '', focus = '';
  paving.userData.shared = true;
  return {
    release() {
      released = true;
      clear();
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
        clear();
        if (ground) dispose(ground);
        ground = group(scene);
        if (sites.length) terraces(ground, lanes, paving);
        visible = '';
      }
      routes = links;
      focus = '';
    },
    focus(at: T.Vector3, path: string) {
      let changed = false;
      const cell = Math.round(at.x / 5) + ',' + Math.round(at.z / laneSpacing);
      if (visible !== cell) {
        visible = cell;
        for (const site of plots.values()) {
          if (site.facade && path !== site.key && !homes.has(site.key)) continue;
          const model = homes.get(site.key);
          const range = Math.hypot(at.x - site.x, at.z - site.z);
          if (range < 23 && !model) {
            const home = parcel(scene, site, seed);
            homes.set(site.key, home);
            if (facades) home.furnish(facades);
            else if (!loading) void load();
            changed = true;
          } else if (model && range > 31) {
            model.close();
            homes.delete(site.key);
            changed = true;
          }
        }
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
