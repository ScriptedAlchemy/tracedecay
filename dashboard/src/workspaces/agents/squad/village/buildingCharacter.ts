import type { Group } from 'three';
import type { RepositoryEntry } from '../model.ts';
import { folderLandmark } from './estateLayout.ts';
import { archedPanel } from './architecturalProfiles.ts';
import type { BuildingProfile } from './buildingProfile.ts';
import { ball, box, disc, group, point, tau } from './models.ts';
import { finial, tone } from './springJoinery.ts';

const oak = '#583022', cedar = '#985034', brass = '#efad44', plaster = '#ffe1ac';
const glazes = ['#246b72', '#425281', '#9b3840', '#c45c32', '#487357', '#623e66'];
const growth = (count: number) => Math.min(6, Math.log2(1 + count));

// The front wall of the projecting bay is at z=1.57, beyond both shells
// and behind the sign. Keep the common porch open below.
function casements(bay: Group, width: number, floor: number, height: number, panes: number, trim = bay) {
  const pitch = (width - .21) / panes;
  const span = Math.min(.58, pitch * .88);
  for (let i = 0; i < panes; i++) {
    const x = (i - (panes - 1) / 2) * pitch;
    archedPanel(trim, oak, x, floor, 1.56, span, height, .05);
    archedPanel(bay, '#ffcf71', x, floor + .05, 1.6, span - .075, height - .1, .025);
    box(trim, oak, x, floor + height * .43, 1.63, .028, height * .81, .025);
    box(trim, oak, x, floor + height * .57, 1.63, span, .036, .03);
  }
  box(trim, cedar, 0, floor, 1.61, width - .09, .075, .16);
}

function clockwork(bay: Group, y: number, loops: number) {
  const teeth = 8 + Math.floor(growth(loops));
  const wheel = group(bay, 0, y, 1.62);
  disc(wheel, oak, 0, 0, 0, .395, .1).rotation.x = Math.PI / 2;
  disc(wheel, brass, 0, 0, .05, .36, .06).rotation.x = Math.PI / 2;
  disc(wheel, '#354351', 0, 0, .08, .285, .03).rotation.x = Math.PI / 2;
  for (let i = 0; i < teeth; i++) {
    const a = tau * i / teeth;
    box(wheel, brass, -.38 * Math.sin(a), .38 * Math.cos(a), .035, .103, .12, .09).rotation.z = a;
  }
  for (let i = 0; i < 3; i++) box(wheel, brass, 0, 0, .1, .045, .6, .04).rotation.z = tau * i / 6;
  ball(wheel, brass, 0, 0, .13, .088);
}

function gable(bay: Group, width: number, eave: number, tile: string, steps: number) {
  const half = width / 2;
  // The lower half of the diamond is embedded in the bay.
  box(bay, plaster, 0, eave, .84, width / Math.SQRT2, width / Math.SQRT2, 1.44).rotation.z = Math.PI / 4;
  for (const side of [-1, 1]) {
    const run = half + .1;
    const slope = group(bay, side * run / 2, eave + half - run / 2, .84);
    slope.rotation.z = -side * Math.PI / 4;
    box(slope, tile, 0, 0, 0, run * Math.SQRT2, .11, 1.68);
    if (!steps) box(slope, oak, 0, -.02, .85, run * Math.SQRT2, .13, .074);
    for (let i = -1; i <= 1; i++)
      box(slope, tone(tile, .08), i * run * .45, .055, 0, .047, .043, 1.66);
  }
  box(bay, cedar, 0, eave + half, .84, .13, .13, 1.74);
  if (steps) {
    const step = width / (2 * steps + 1);
    for (let i = -steps; i <= steps; i++) {
      const h = (steps + 1 - Math.abs(i)) * step + .12;
      box(bay, plaster, i * step, eave + h / 2, 1.67, step, h, .16);
      box(bay, tile, i * step, eave + h, 1.67, step + .04, .08, .21);
    }
  }
  const z = steps ? 1.76 : 1.57;
  disc(bay, oak, 0, eave + .22, z, .157, .05).rotation.x = Math.PI / 2;
  disc(bay, brass, 0, eave + .22, z + .03, .11, .04).rotation.x = Math.PI / 2;
}

function cupola(bay: Group, width: number, eave: number, tile: string, profile: BuildingProfile) {
  const roof = group(bay, 0, eave, .84);
  const r = width * .54;
  disc(roof, oak, 0, .1, 0, r, .22);
  disc(roof, brass, 0, .22, 0, r + .03, .06);
  if (profile.awaits) {
    const rise = .57 + growth(profile.awaits) * .085;
    ball(roof, tile, 0, .24, 0, r, rise, r);
    for (let i = 0; i < 3; i++)
      ball(roof, brass, 0, .24, 0, r + .022, rise + .025, .033).rotation.y = i * Math.PI / 3;
    disc(roof, oak, 0, rise + .26, 0, .17, .14);
    finial(roof, brass, 0, rise + .32, 0, .38);
  } else {
    const rise = .91 + growth(profile.methods + profile.classes) * .12;
    point(roof, tone(tile, -.08), 0, .54, 0, r + .085, .6);
    point(roof, tile, 0, .42 + rise / 2, 0, r * .82, rise);
    disc(roof, brass, 0, .42, 0, r * .83, .044);
    finial(roof, brass, 0, .37 + rise, 0, .36);
  }
}

// A glazed monitor runs across the opposite roof on import-heavy files.
// Otherwise the same space holds the flues for calls and writes.
function roofWorks(parent: Group, side: number, profile: BuildingProfile, tile: string) {
  if (profile.imports > profile.calls + profile.writes) {
    const panes = Math.min(5, 1 + Math.ceil(growth(profile.imports) / 1.5));
    const span = panes * .29;
    const ridge = group(parent, side * 1.24, 0, .14);
    const top = 4.94 + .09 * growth(profile.imports);
    // Open posts let the bookshelves in the close shell show through.
    for (const edge of [-1, 1]) box(ridge, oak, edge * (span / 2 - .05), 1.83, 0, .1, 3.66, .18);
    box(ridge, cedar, 0, (top + 3.6) / 2, 0, span, top - 3.6, .64);
    box(ridge, oak, 0, top - .55, 0, span + .09, .1, .73);
    for (let i = 0; i < panes; i++)
      box(ridge, '#ffca69', (i - (panes - 1) / 2) * .29, top - .26, 0, .23, .43, .67);
    for (const slope of [-1, 1])
      box(ridge, tile, 0, top + .1, slope * .2, span + .18, .09, .52).rotation.x = slope * .6;
    box(ridge, brass, 0, top + .25, 0, span + .23, .086, .1);
    return;
  }
  const load = Math.min(9, Math.log2(1 + profile.calls + profile.writes));
  if (!load) return;
  const stacks = Math.ceil(load / 3);
  const brick = profile.writes ? '#a3442f' : '#846456';
  for (let i = 0; i < stacks; i++) {
    const x = side * (1.34 + (i - (stacks - 1) / 2) * .49);
    const step = profile.shape & 4096 ? i : stacks - i - 1;
    const height = 4.78 + load * .15 - step * .34;
    const stack = group(parent, x, 0, .06 + .09 * ((profile.shape >>> (13 + 2 * i)) & 3));
    box(stack, brick, 0, height / 2, 0, .35, height, .44);
    for (const y of [height - .38, height]) box(stack, oak, 0, y, 0, .43, .12, .52);
    disc(stack, cedar, 0, height + .15, 0, .15, .23);
    disc(stack, brass, 0, height + .25, 0, .18, .065);
    disc(stack, '#382324', 0, height + .287, 0, .12, .015);
  }
}

// Attach once to the parcel before batch(). The kit can exchange the shell
// underneath without losing these instances or cloning the Blender materials.
export function buildingCharacter(parent: Group, profile: BuildingProfile | undefined, address = 0, bytes?: number) {
  // An unsampled address still gets individual joinery. File size can raise
  // its eaves, but only analyzed buildings carry operation-specific fittings.
  const { shape = address, functions = 0, methods = 0, classes = 0, types = 0, fields = 0,
    declarations = 0, exports = 0, branches = 0, loops = 0 } = profile ?? {};
  const side = shape & 1 ? -1 : 1;
  const tile = glazes[(shape >>> 1) % glazes.length]!;
  const bay = group(parent, side * (1.22 + ((shape >>> 5) & 7) * .016), 0, 0);
  const width = 1.04 + .045 * growth(functions + methods + fields) + .013 * ((shape >>> 8) & 3);
  const rise = profile ? .17 * growth(declarations) + .065 * growth(branches) : .17 * growth((bytes ?? 0) / 512);
  const eave = 3.64 + rise + .06 * ((shape >>> 10) & 3);
  const base = 2.27;
  box(bay, plaster, 0, (eave + base) / 2, .84, width, eave - base, 1.46);
  for (const edge of [-1, 1]) {
    const x = edge * (width / 2 - .035);
    box(bay, oak, x, base / 2, .91, .11, base, .15);
    box(bay, cedar, x, base - .28, 1.21, .102, .87, .11).rotation.x = Math.PI / 4;
    for (const z of [.11, 1.57]) box(bay, oak, x, (eave + base) / 2, z, .092, eave - base, .1);
    const wall = group(bay, edge * width / 2, (eave + base) / 2, .84);
    wall.rotation.y = edge * Math.PI / 2;
    for (const tilt of [-1, 1])
      box(wall, cedar, 0, 0, 0, .068, Math.hypot(1.4, eave - base), .055)
        .rotation.z = tilt * Math.atan2(1.4, eave - base);
  }
  for (const y of [base, eave]) {
    box(bay, oak, 0, y, .84, width + .13, .14, 1.64);
    box(bay, brass, 0, y + .04, .84, width + .15, .036, 1.66);
  }
  const upper = eave - base > 2;
  const panes = Math.min(3, Math.max(1, functions + methods));
  if (upper) casements(bay, width, base + .16, eave - base - 1.39, panes);
  if (loops) clockwork(bay, upper ? eave - .64 : (base + eave) / 2, loops);
  else casements(bay, width, upper ? eave - 1.08 : base + .17,
    upper ? .93 : eave - base - .34, upper ? Math.min(3, 1 + exports) : panes);
  if (profile && classes && fields > methods && !profile.awaits) {
    // State-heavy classes finish in a square keep with a recessed parapet.
    const merlons = 2 + Math.floor(growth(fields) / 3);
    box(bay, tile, 0, eave + .135, .84, width + .08, .16, 1.6);
    for (const edge of [-1, 1]) for (let i = 0; i < merlons; i++) {
      const offset = i / (merlons - 1) - .5;
      box(bay, plaster, offset * (width - .18), eave + .34, .84 + edge * .68, .22, .26, .22);
      if (i > 0 && i < merlons - 1)
        box(bay, plaster, edge * (width - .18) / 2, eave + .34, .84 + offset * 1.36, .22, .26, .22);
    }
  } else if (profile && (classes || methods || profile.awaits)) cupola(bay, width, eave, tile, profile);
  else gable(bay, width, eave, tile, types ? Math.min(4, 1 + Math.ceil(growth(types) / 2)) : 0);
  if (profile) roofWorks(parent, -side, profile, tile);
}

type Landmark = ReturnType<typeof folderLandmark>;
const roofs: Record<Landmark['role'], string> = {
  source: '#236572', tests: '#374984', docs: '#b54428',
  config: '#86435a', assets: '#128270', generated: '#793832',
};

// These are architectural conventions. Code operations belong to an analyzed
// file, so a folder never gets a cog or a work stack from its descendant count.
function crown(bay: Group, role: Landmark['role'], eave: number, tile: string) {
  const roof = group(bay, 0, eave, .84);
  box(roof, oak, 0, .04, 0, 1.19, .11, 1.6);
  box(roof, brass, 0, .1, 0, 1.18, .038, 1.55);
  switch (role) {
    case 'tests': {
      const r = .56;
      disc(roof, oak, 0, .18, 0, r + .04, .16);
      ball(roof, tile, 0, .25, 0, r, .58, r);
      for (const a of [0, Math.PI / 3, 2 * Math.PI / 3])
        ball(roof, brass, 0, .25, 0, r + .014, .59, .023).rotation.y = a;
      const scope = group(roof, .14, .7, .12);
      scope.rotation.z = -.92;
      disc(scope, brass, 0, 0, 0, .104, .74);
      disc(scope, oak, 0, .37, 0, .124, .1);
      break;
    }
    case 'assets': {
      const eave = .48, half = .51, ridge = eave + half;
      box(roof, '#76c5a2', 0, eave / 2, 0, 1.02, eave, 1.35);
      box(roof, '#9cdcbb', 0, eave, 0, half * Math.SQRT2, half * Math.SQRT2, 1.35).rotation.z = Math.PI / 4;
      for (const side of [-1, 1]) {
        box(roof, tile, side * half, eave, 0, .09, .09, 1.49);
        box(roof, '#5aaf9d', side * half / 2, (eave + ridge) / 2 + .035, 0,
          half * Math.SQRT2 + .07, .08, 1.49).rotation.z = -side * Math.PI / 4;
        for (const z of [-.65, 0, .65]) box(roof, tile, side * half, .37, z, .065, .3, .065);
      }
      box(roof, tile, 0, ridge, 0, .1, .13, 1.53);
      break;
    }
    case 'generated':
    case 'config':
      for (const side of [-1, 1]) {
        const x = side * .32;
        if (role === 'generated') {
          disc(roof, tile, x, .49, 0, .23, .8);
          disc(roof, oak, x, .89, 0, .29, .14);
          disc(roof, brass, x, .97, 0, .26, .06);
        } else {
          for (const z of [-.51, .51]) box(roof, tile, x, .31, z, .34, .41, .39);
          box(roof, oak, x * 1.44, .28, 0, .19, .36, .33);
          point(roof, tile, 0, .53, x, .31, .85);
        }
      }
      break;
    case 'docs':
      gable(bay, 1.02, eave + .08, tile, 2);
      finial(roof, brass, 0, .66, 0, .3);
      break;
    case 'source':
      point(roof, tile, 0, .51, 0, .65, .84);
      finial(roof, brass, 0, .88, 0, .24);
      break;
  }
}

// Grow out of the six street shells, above their common occupied study.
// Rear towers and front bays share a ridge, never a second portal. Keeping
// every unit inside the eaves leaves room for the flag, signs and conduits.
export function folderCharacter(parent: Group, entry: RepositoryEntry, detail = parent) {
  const { role, plan } = folderLandmark(entry);
  const tile = roofs[role];
  function wing(x: number, rear: boolean, floors: number | undefined, hall = false) {
    const bay = group(parent, x);
    if (rear) bay.rotation.y = Math.PI;
    const width = hall ? .92 : 1.02;
    const eave = floors ? 5.14 + floors * .26 : hall ? 5.71 : 5.24;
    const base = 2.24;
    box(bay, plaster, 0, (eave + base) / 2, .84, width, eave - base, 1.44);
    for (const side of [-1, 1]) {
      const post = side * (width / 2 - .027);
      box(bay, oak, post, (eave + base) / 2, 1.56, .075, eave - base, .092);
      box(bay, cedar, side * width / 2, (eave + base) / 2, .84, .066, eave - base, .073);
    }
    const trim = detail === parent ? bay : group(detail, x);
    if (rear) trim.rotation.y = Math.PI;
    const rows = floors ? Math.ceil(floors / 2) + 1 : 2;
    const pitch = (eave - base) / rows;
    for (let row = 0; row < rows; row++) {
      const floor = base + row * pitch;
      box(bay, oak, 0, floor, .84, width + .08, .086, 1.59);
      casements(bay, width, floor + .135, pitch - .27, 2, trim);
      if (floor > 3.4) {
        for (const side of [-1, 1]) {
          const z = .84 + side * .34;
          box(trim, oak, 0, floor + pitch / 2, z, width + .033, pitch * .69, .395);
          box(bay, '#ffca66', 0, floor + pitch / 2, z, width + .05, pitch * .56, .287);
          box(trim, cedar, 0, floor + pitch * .57, z, width + .075, .045, .328);
        }
      }
    }
    if (floors) crown(bay, role, eave, tile);
    else gable(bay, width, eave, tile, 0);
  }
  const frontage = plan.floors.length > 2 ? .88 : 1.31;
  for (let i = 0; i < plan.annexes; i++) wing(i ? frontage : -frontage, false, plan.floors[i + 2]);
  if (plan.terraces) wing(0, true, undefined, true);
  for (let i = 0; i < Math.min(2, plan.floors.length); i++) wing(i ? 1.31 : -1.31, true, plan.floors[i]);
}
