import * as T from 'three';
import { buildingCharacter, folderCharacter } from './buildingCharacter.ts';
import { squadHash } from '../layout.ts';
import { streetStyle, type DistrictSite } from './coastalDistrict.ts';
import type { WorldRoute } from './worldmap.ts';
import { ball, batch, box, dispose, group, panel, point, shape } from './models.ts';
import { streetKit, type Facades, type StreetKit } from './streetKit.ts';
import { brush } from './paint.ts';
import { meadowClump } from './vegetation.ts';
import { flag } from './fileStreet.ts';
import { nameParts } from './fileName.ts';
import { conduits } from './streetPipes.ts';
import { doorstep } from './streetDistance.ts';
import { townGate, type GateParts } from './townGate.ts';
import { streetTerrain, type LandWidth, type MapBounds } from './streetTerrain.ts';

const graphemes = typeof Intl.Segmenter === 'function' && new Intl.Segmenter();
function letters(text: string) {
  const name = text.normalize().replace(/\s+/gu, ' ').trim() || '…';
  return graphemes ? Array.from(graphemes.segment(name), part => part.segment) : Array.from(name);
}

const signLimit = (site: DistrictSite) => site.warning ? 18 : 22;

// Keep how the name starts and what kind of file it is. A path keeps its file name.
function fit(text: string[], site: DistrictSite, suffix = '') {
  const limit = signLimit(site) - suffix.length;
  if (text.length <= limit) return text.join('') + suffix;
  const slash = text.lastIndexOf('/');
  const name = slash >= 0 && text.length - slash <= limit - 4 ? text.length - slash : 0;
  const kind = letters(nameParts(text.join(''))[1] || ' ').length;
  const tail = name || (kind > 1 && kind <= limit - 4 ? kind : limit - Math.floor(limit / 2) - 1);
  return text.slice(0, limit - tail - 1).join('') + '…' + text.slice(-tail).join('') + suffix;
}

// Names in one group can start alike. Keep that start short and show where they part.
function fitApart(text: string[], shared: number, site: DistrictSite, suffix = '') {
  const name = text.slice(text.lastIndexOf('/') + 1), parted = shared - (text.length - name.length);
  const limit = signLimit(site) - suffix.length;
  if (parted < 1 || name.length <= limit) {
    const start = text[shared - 1] === '/' ? shared : shared - 2;
    return fit(start > 1 ? ['…', ...text.slice(start)] : text, site, suffix);
  }
  const kind = letters(nameParts(name.join(''))[1] || ' ').slice(0, 9);
  // When the name simply ends there, the letters before its ending are the difference.
  const rest = name.slice(Math.min(parted, name.length - kind.length - 2));
  const head = Math.max(3, limit - 1 - rest.length);
  if (head + 1 + rest.length <= limit) return name.slice(0, head).join('') + '…' + rest.join('') + suffix;
  return name.slice(0, head).join('') + '…' + rest.slice(0, limit - head - 2 - kind.length).join('') + '…' +
    name.slice(-kind.length).join('') + suffix;
}

// Resolve signs against the whole survey, before distance culling. The HUD and
// navigation keep the unabridged address even when two paths look identical.
export function streetSigns(sites: Iterable<DistrictSite>) {
  const groups = new Map<string, DistrictSite[]>();
  const signs = new Map<string, string>();
  for (const site of sites) {
    if (site.facade) continue;
    const name = site.project?.label ?? site.landing?.label ?? site.label.split('/').at(-1)!;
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
    let number = 1;
    for (const { site, text } of rows) {
      // A project ID can be a prefix of another (harbor, harbor-retired).
      // Keep the human name even when the distinguishing suffix is empty.
      const sign = (suffix?: string) => site.project ? fit(letters(site.project.label + ' · ' + site.project.id), site, suffix)
        : identical ? fit(text, site, suffix) : fitApart(text, shared, site, suffix);
      let title = sign();
      while (taken.has(title)) title = sign(' · ' + number++);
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
  const size = Math.max(48, Math.min(76, Math.floor(76 * width / ink.measureText(label).width)));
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
    const x = side * 1.74;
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

function parcel(parent: T.Object3D, site: DistrictSite, seed: number, kit: StreetKit, title?: string) {
  const { key, x, y, z, side } = site;
  const stamp = seed ^ squadHash(key);
  const house = group(parent, x, y, z);
  house.name = key;
  if (side > 0) house.rotation.y = Math.PI;
  house.translateZ(-doorstep.landing - doorstep.threshold);
  let style = streetStyle(site);
  const random = brush(stamp);
  const timber = random() < .48;
  for (const sign of [-1, 1]) {
    const tub = group(house, sign * 1.74, 0, 1.73);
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
  batch(house);
  let folderDetails: T.Group | undefined;
  let bounds: T.Box3 | undefined;
  // Survey refreshes can briefly withdraw the graph and then return it.
  // Keep the foundation and its occupied rooms while the trim and roof change.
  function decorate() {
    bounds = undefined;
    const trim = group(house);
    if (site.project) {
      if (gate) townGate(trim, gate, site.project.id, title ?? site.project.label, site.town);
      return trim;
    }
    if (title !== undefined) parcelSign(trim, key, title, !!site.warning);
    frontage(trim, site);
    const entry = site.entry ?? site.region?.entry;
    folderDetails = undefined;
    if (entry?.folder) {
      const details = new T.Group();
      folderCharacter(trim, entry, details);
      if (details.children.length) folderDetails = details;
    } else buildingCharacter(trim, site.profile, stamp, entry?.bytes);
    batch(trim);
    if (folderDetails) {
      batch(folderDetails);
      folderDetails.name = 'folder-windows';
      folderDetails.visible = false;
      trim.add(folderDetails);
    }
    if (site.entry?.changed) batch(flag(trim, site.entry.changed, { x: 1.24, z: 2.26, scale: 0.78 }));
    return trim;
  }
  let gate: GateParts | undefined;
  let trim = decorate();
  // The visitor owns its overlays and workshop buffers. Detach them before
  // a streamed parcel retires the rest of its street furniture.
  const fittings = group(house);
  let building: T.Object3D | undefined;
  let closed = false;
  return {
    async raise(changed: () => void) {
      const parts = site.project && await kit.gate();
      if (!parts || closed) return;
      gate = parts;
      dispose(trim);
      trim = decorate();
      changed();
    },
    get site() { return site; },
    get rail() { return trim.getObjectByName('code-lanterns'); },
    fittings,
    folderBounds() {
      if (building && (site.entry ?? site.region?.entry)?.folder)
        return bounds ??= new T.Box3().setFromObject(house);
    },
    detail(camera: T.Vector3) {
      if (!folderDetails) return false;
      const reach = folderDetails.visible ? 22 : 18;
      const nearby = (camera.x - x) ** 2 + (camera.y - y - 4) ** 2 + (camera.z - z) ** 2 < reach ** 2;
      if (folderDetails.visible === nearby) return false;
      folderDetails.visible = nearby;
      return true;
    },
    refresh(next: DistrictSite, facades: Facades | undefined, label?: string) {
      if (next.x !== x || next.y !== y || next.z !== z || next.lane !== site.lane || next.side !== side ||
          next.entry?.path !== site.entry?.path || next.entry?.folder !== site.entry?.folder ||
          next.region?.entry.path !== site.region?.entry.path) return false;
      const nextStyle = streetStyle(next);
      if (nextStyle !== style) {
        style = nextStyle;
        building?.removeFromParent();
        if (facades) this.furnish(facades);
      }
      if (label !== title || (next !== site && JSON.stringify(next) !== JSON.stringify(site))) {
        site = next;
        title = label;
        dispose(trim);
        trim = decorate();
      }
      return true;
    },
    furnish(facades: Facades) {
      bounds = undefined;
      // A project is entered through a gate. It never borrows a file's house.
      if (site.project) return;
      building = facades(style);
      house.add(building);
    },
    close() {
      fittings.clear();
      closed = true;
      building?.removeFromParent();
      dispose(house);
    },
  };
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
  const mountRadius = 23, retentionRadius = 31, overviewPadding = 5;
  const rowOf = (z: number) => Math.floor(z / mountRadius);
  const rows = new Map<number, DistrictSite[]>();
  let signs = new Map<string, string>();
  const ground = streetTerrain(scene, seed, paving);
  let pipes: T.Group | undefined;
  let advance: ReturnType<typeof conduits>;
  let surveyView = false;
  let routes: readonly WorldRoute[] = [];
  let layout = '', visible = '';
  let breadth: LandWidth | undefined;
  let focus: string | undefined;
  paving.userData.shared = 'world';
  return {
    release() {
      released = true;
      if (pipes) dispose(pipes);
      clear();
      ground.clear();
      if (!shared) kit.close();
      paving.userData.shared = false;
    },
    update(sites: readonly DistrictSite[], links: readonly WorldRoute[], width?: LandWidth) {
      const next = JSON.stringify(sites);
      if (next !== layout || width !== breadth) {
        breadth = width;
        layout = next;
        plots.clear();
        for (const site of sites) {
          // Only the unsigned, public building shell may remain at departure.
          // A newly admitted address always owns its own plot.
          if (!site.facade || !sites.some(s => !s.facade && s.x === site.x && s.z === site.z))
            plots.set(site.key, site);
        }
        rows.clear();
        for (const site of plots.values()) {
          const row = rowOf(site.z);
          const occupants = rows.get(row) ?? [];
          occupants.push(site);
          rows.set(row, occupants);
        }
        signs = streetSigns(plots.values());
        // Opening a folder appends real doors to the same street. Keep the
        // mounted neighbors, but retire withdrawn or changed signs immediately.
        for (const [key, home] of homes) {
          const nextSite = plots.get(key);
          if (nextSite && home.refresh(nextSite, facades, signs.get(key))) continue;
          home.close();
          homes.delete(key);
        }
        ground.update(plots.values(), width);
        visible = '';
      }
      routes = links;
      focus = undefined;
    },
    building(key: string) {
      return facades ? homes.get(key)?.fittings.parent : undefined;
    },
    folderBounds: (key: string) => homes.get(key)?.folderBounds(),
    civic(key: string) {
      const home = homes.get(key);
      const site = home?.site;
      if (facades && site && (site.project || site.home || site.entry?.folder || site.region?.entry.folder))
        return home!.fittings;
    },
    fittings(key: string, path: string) {
      const home = homes.get(key);
      const entry = home?.site.entry ?? home?.site.region?.entry;
      if (facades && entry && !entry.folder && entry.path === path) return home?.fittings;
    },
    trace(now: number, still: boolean) {
      if (advance && !advance(now, still)) advance = undefined;
      // Request another frame until the stopped neighborhood is fully planted.
      return !!advance || ground.settling;
    },
    focus(at: T.Vector3, path: string, overview?: MapBounds, camera = at) {
      let changed = ground.focus(at, overview);
      const cell = [Math.round(at.x / 2), Math.round(at.z / 2),
        overview?.center.x, overview?.center.z, overview?.radius].join(',');
      if (visible !== cell || focus !== path) {
        visible = cell;
        const mapped = (site: DistrictSite) => !!overview &&
          Math.hypot(overview.center.x - site.x, overview.center.z - site.z) <= overview.radius + overviewPadding;
        for (const [key, model] of homes) {
          const site = model.site;
          if ((!site.facade || path === key) &&
              (Math.hypot(at.x - site.x, at.z - site.z) <= retentionRadius || mapped(site))) continue;
          model.close();
          homes.delete(key);
          changed = true;
        }
        const admit = (from: number, to: number) => {
          for (let row = rowOf(from); row <= rowOf(to); row++) {
            for (const site of rows.get(row) ?? []) {
              if (homes.has(site.key) || site.facade && path !== site.key) continue;
              if (Math.hypot(at.x - site.x, at.z - site.z) >= mountRadius && !mapped(site)) continue;
              const home = parcel(scene, site, seed, kit, signs.get(site.key));
              homes.set(site.key, home);
              if (site.project) void home.raise(() => ready?.(true));
              if (facades) home.furnish(facades);
              else if (!loading) void load();
              changed = true;
            }
          }
        };
        admit(at.z - mountRadius, at.z + mountRadius);
        if (overview) {
          const radius = overview.radius + overviewPadding;
          admit(overview.center.z - radius, overview.center.z + radius);
        }
      }
      if (focus !== path || surveyView !== !!overview || (pipes && changed)) {
        surveyView = !!overview;
        focus = path;
        if (pipes) dispose(pipes);
        const source = plots.get(path)?.entry?.path;
        // The map is another camera on the same street. Include its visible
        // graph even when the player is still standing in the square.
        const mounted = new Set(Array.from(homes.keys(), key => plots.get(key)?.entry?.path));
        const links = routes.filter(route => route.traceFrom || (overview
          ? mounted.has(route.from) && mounted.has(route.to)
          : route.from === source || route.to === source));
        pipes = links.length ? group(scene) : undefined;
        advance = pipes && conduits(pipes, plots.values(), links, homes);
        changed = true;
      }
      for (const home of homes.values()) {
        if (home.detail(camera)) changed = true;
      }
      return changed;
    },
  };
}
