import * as T from 'three';
import { boundBook, cagedLantern, clothFlag, turned } from './craftedProps.ts';
import { civicBuilding, type CivicRoom, type CivicTheme, type CivicView } from './civicInterior.ts';
import { bayAt } from './fileHouseConduits.ts';
import { galleryLights, roofFacts, studySlots } from './fileHouse.ts';
import { brass, brassLight, iron, oak, oakDark, oakLight, plate, walnut } from './fileHouseRooms.ts';
import { ball, batch, beam, box, disc, group, v } from './models.ts';
import { finishSurface } from './surfaces.ts';

// A civic building reuses the file house cutaway shell. Each bay holds one
// room of the civic plan. Furniture follows the room's evidence: a resident's
// desk lamp is lit only while the thread works, a change ledger grows bars
// only for recorded additions and deletions, a tool bench shows the recorded
// outcome. The theme picks the back wall and one fixture so neighbouring
// buildings read differently. It carries no claim about the code.

type Finish = { wall: string; rug: string; trim: string };
const themes: Record<CivicTheme, Finish> = {
  archive: { wall: '#8c7a5c', rug: '#5a4a2c', trim: '#c9a25a' },
  gatehouse: { wall: '#7d7466', rug: '#3c5c6e', trim: '#d0a85a' },
  home: { wall: '#b08158', rug: '#8a3b33', trim: '#e0b366' },
  hall: { wall: '#94704a', rug: '#6e2730', trim: '#e2b552' },
  workshop: { wall: '#9a6a44', rug: '#5d4630', trim: '#c58a3e' },
  library: { wall: '#7a5a42', rug: '#2f4f6e', trim: '#d6ac57' },
  observatory: { wall: '#4f5878', rug: '#263552', trim: '#d9c07a' },
  glasshouse: { wall: '#8aa27a', rug: '#4f6e3e', trim: '#d2b66a' },
  forge: { wall: '#6c5048', rug: '#4a2a22', trim: '#c97a3a' },
  mill: { wall: '#a08a68', rug: '#6e5a34', trim: '#cfa457' },
  cottage: { wall: '#b49a72', rug: '#7a4a3a', trim: '#d9b072' },
};

const outcomes: Record<string, string> = {
  completed: '#6fb15a', failed: '#c4483a', cancelled: '#8a8580', interrupted: '#b9883a',
};

function shell(p: T.Object3D, finish: Finish) {
  box(p, finish.wall, 0, 0.66, 0.745, 1.94, 1.2, 0.03);
  box(p, oakDark, 0, 0.21, 0.765, 1.94, 0.24, 0.016);
  box(p, finish.trim, 0, 0.335, 0.776, 1.94, 0.024, 0.03);
  box(p, oak, 0, 0.065, 0.88, 1.96, 0.06, 0.3);
  box(p, finish.rug, 0, 0.1, 0.92, 1.18, 0.012, 0.16);
  box(p, finish.trim, 0, 0.107, 0.92, 1.08, 0.004, 0.12);
  box(p, oakDark, 0, 1.235, 0.83, 1.98, 0.08, 0.18);
  for (const side of [-1, 1]) box(p, oak, side * 0.955, 0.66, 0.88, 0.07, 1.2, 0.12);
}

// One fixture per theme sits at the left of every bay.
const fixtures: Record<CivicTheme, (p: T.Object3D) => void> = {
  archive(p) {
    box(p, walnut, -0.68, 0.42, 0.81, 0.36, 0.64, 0.1);
    for (let row = 0; row < 4; row++) for (const x of [-0.76, -0.6]) {
      box(p, oakLight, x, 0.19 + row * 0.15, 0.865, 0.13, 0.11, 0.01);
      ball(p, brass, x, 0.19 + row * 0.15, 0.872, 0.009);
    }
  },
  gatehouse(p) {
    box(p, walnut, -0.6, 0.78, 0.765, 0.56, 0.36, 0.02);
    box(p, '#e6cc94', -0.6, 0.78, 0.778, 0.5, 0.3, 0.006);
    for (const t of [-0.15, 0, 0.15]) box(p, '#7a5535', -0.6 + t, 0.78, 0.783, 0.006, 0.27, 0.002);
  },
  home(p) {
    box(p, '#7a6a5c', -0.68, 0.32, 0.79, 0.4, 0.44, 0.08);
    box(p, '#2a1a14', -0.68, 0.26, 0.83, 0.24, 0.2, 0.02);
    box(p, '!#f08a3a', -0.68, 0.2, 0.84, 0.16, 0.06, 0.01);
    box(p, oakDark, -0.68, 0.55, 0.83, 0.46, 0.04, 0.1);
  },
  hall(p) {
    beam(p, brass, v(-0.75, 1.12, 0.8), v(-0.45, 1.12, 0.8), 0.008);
    clothFlag(p, '#7a2230', -0.6, 0.86, 0.8, 0.26, 0.44);
    box(p, '#e2b552', -0.6, 0.86, 0.812, 0.06, 0.14, 0.004);
  },
  workshop(p) {
    box(p, oakDark, -0.62, 0.78, 0.77, 0.5, 0.3, 0.02);
    for (const x of [-0.78, -0.66, -0.54]) beam(p, iron, v(x, 0.7, 0.79), v(x, 0.86, 0.79), 0.01);
  },
  library(p) {
    box(p, walnut, -0.62, 0.55, 0.79, 0.5, 0.9, 0.03);
    for (let shelf = 0; shelf < 3; shelf++) {
      box(p, oak, -0.62, 0.2 + shelf * 0.28, 0.83, 0.46, 0.02, 0.09);
      for (let i = 0; i < 6; i++) box(p, ['#7d3b32', '#3f5f78', '#5d7047', '#9b7a3c'][(i + shelf) % 4]!,
        -0.8 + i * 0.07, 0.29 + shelf * 0.28, 0.83, 0.04, 0.15, 0.07);
    }
  },
  observatory(p) {
    disc(p, '#1c2440', -0.6, 0.78, 0.77, 0.24, 0.02).rotation.x = Math.PI / 2;
    for (const [x, y] of [[-0.68, 0.84], [-0.55, 0.72], [-0.5, 0.88], [-0.7, 0.68]] as const)
      ball(p, '!#f6e7a8', x, y, 0.785, 0.012);
    const scope = group(p, -0.62, 0.4, 0.86);
    scope.rotation.z = 0.7;
    disc(scope, brass, 0, 0.1, 0, 0.025, 0.3);
  },
  glasshouse(p) {
    for (const x of [-0.78, -0.56]) {
      turned(group(p, x, 0.095, 0.86), '#a1563d', [[0, 0], [0.05, 0], [0.065, 0.09], [0, 0.09]], 10);
      for (let i = 0; i < 5; i++) box(p, i % 2 ? '#4f7b3e' : '#6a9449', x + (i - 2) * 0.02, 0.26, 0.86, 0.03, 0.14, 0.01)
        .rotation.z = (i - 2) * 0.3;
    }
  },
  forge(p) {
    box(p, iron, -0.62, 0.28, 0.88, 0.26, 0.1, 0.1);
    box(p, iron, -0.62, 0.17, 0.88, 0.12, 0.14, 0.08);
    box(p, '#3a2a26', -0.62, 0.7, 0.77, 0.4, 0.42, 0.02);
    box(p, '!#ff7a2a', -0.62, 0.6, 0.78, 0.22, 0.1, 0.01);
  },
  mill(p) {
    const stone = disc(p, '#9c9488', -0.6, 0.62, 0.8, 0.22, 0.05);
    stone.rotation.x = Math.PI / 2;
    disc(p, oakDark, -0.6, 0.62, 0.83, 0.04, 0.03).rotation.x = Math.PI / 2;
    for (let i = 0; i < 2; i++) box(p, '#d8c49a', -0.72 + i * 0.2, 0.17, 0.88, 0.12, 0.14, 0.1);
  },
  cottage(p) {
    box(p, '#e9dcc0', -0.6, 0.78, 0.765, 0.36, 0.3, 0.01);
    box(p, walnut, -0.6, 0.78, 0.77, 0.018, 0.3, 0.012);
    box(p, walnut, -0.6, 0.78, 0.77, 0.36, 0.018, 0.012);
    box(p, '#5d7047', -0.6, 0.3, 0.86, 0.3, 0.36, 0.08);
  },
};

function desk(p: T.Object3D, x: number, w: number) {
  box(p, oak, x, 0.44, 0.9, w, 0.034, 0.2);
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    box(p, oakDark, x + sx * (w / 2 - 0.035), 0.27, 0.9 + sz * 0.07, 0.034, 0.345, 0.034);
}

function lantern(p: T.Object3D, x: number, y: number, lit: boolean) {
  const lamp = group(p, x, y, 0.9);
  cagedLantern(lamp, 0.2, lit);
}

const furnish: { [K in CivicRoom['kind']]: (p: T.Object3D, room: Extract<CivicRoom, { kind: K }>) => void } = {
  resident(p, room) {
    desk(p, 0.2, 0.7);
    box(p, '#e9dcbc', 0.12, 0.462, 0.9, 0.22, 0.006, 0.14);
    lantern(p, 0.46, 0.46, room.state === 'working');
    // One pennant per pending request, up to three.
    for (let i = 0; i < Math.min(3, room.requests); i++) {
      beam(p, brass, v(0.66 - i * 0.12, 1.0, 0.86), v(0.66 - i * 0.12, 0.8, 0.86), 0.005);
      clothFlag(p, '#c4483a', 0.66 - i * 0.12 + 0.04, 0.95, 0.86, 0.08, 0.1);
    }
  },
  change(p, room) {
    desk(p, 0.2, 0.6);
    const book = boundBook(group(p, 0.04, 0.5, 0.9), room.removed ? '#5a504a' : '#7d3b32', 0.16, 0.06, 0.12);
    book.rotation.x = -Math.PI / 2;
    // Bar heights follow log-scaled recorded counts; an absent count draws no bar.
    const bar = (count: number) => Math.min(0.62, 0.08 + Math.log10(count + 1) * 0.2);
    if (room.additions !== undefined) box(p, '#6fb15a', 0.36, 0.46 + bar(room.additions) / 2, 0.86, 0.06, bar(room.additions), 0.04);
    if (room.deletions !== undefined) box(p, '#c4483a', 0.46, 0.46 + bar(room.deletions) / 2, 0.86, 0.06, bar(room.deletions), 0.04);
  },
  tool(p, room) {
    box(p, oakDark, 0.2, 0.36, 0.88, 0.7, 0.05, 0.22);
    for (const x of [-0.12, 0.52]) box(p, oakDark, x, 0.22, 0.88, 0.05, 0.25, 0.18);
    box(p, iron, 0.05, 0.41, 0.88, 0.16, 0.05, 0.08);
    if (room.test) for (let i = 0; i < 3; i++) disc(p, '#c8d6d0', 0.28 + i * 0.07, 0.47, 0.88, 0.018, 0.1);
    ball(p, '!' + (outcomes[room.outcome] ?? '#8a8580'), 0.5, 0.58, 0.86, 0.05);
  },
  ledger(p, room) {
    // Drawers grow with log-scaled file counts. Red tabs mark changed entries.
    const drawers = Math.max(1, Math.min(12, Math.ceil(Math.log2(room.files + 1))));
    const flagged = Math.min(drawers, room.changed > 0 ? Math.max(1, Math.ceil(drawers * room.changed / Math.max(1, room.files))) : 0);
    box(p, walnut, 0.24, 0.13 + Math.ceil(drawers / 3) * 0.065, 0.83, 0.62, Math.ceil(drawers / 3) * 0.13 + 0.04, 0.14);
    for (let i = 0; i < drawers; i++) {
      const x = 0.04 + (i % 3) * 0.2, y = 0.18 + Math.floor(i / 3) * 0.13;
      box(p, i < flagged ? '#a84a3a' : oakLight, x, y, 0.905, 0.17, 0.1, 0.01);
      ball(p, brass, x, y, 0.913, 0.01);
    }
  },
  structure(p, { profile }) {
    // One shelf per declaration family; a stack grows with its log-scaled count.
    // Call and import cords hang from the beam only where the sample records them.
    const families = [[profile.functions, '#5d7047'], [profile.classes, '#3f5f78'], [profile.methods, '#9b7a3c'],
      [profile.types, '#6b4a6e']] as const;
    box(p, walnut, 0.24, 0.5, 0.79, 0.64, 0.84, 0.03);
    families.forEach(([count, tint], i) => {
      const y = 0.17 + i * 0.2;
      box(p, oak, 0.24, y, 0.83, 0.6, 0.02, 0.1);
      const books = count ? Math.min(8, 1 + Math.floor(Math.log2(count + 1))) : 0;
      for (let b = 0; b < books; b++) box(p, tint, 0.0 + b * 0.065, y + 0.075, 0.83, 0.045, 0.13, 0.075);
    });
    if (profile.calls) beam(p, '#5a8ad0', v(0.62, 1.19, 0.86), v(0.62, 1.19 - Math.min(0.5, 0.1 + Math.log10(profile.calls + 1) * 0.2), 0.86), 0.01);
    if (profile.imports) beam(p, '#c9a25a', v(0.7, 1.19, 0.86), v(0.7, 1.19 - Math.min(0.5, 0.1 + Math.log10(profile.imports + 1) * 0.2), 0.86), 0.01);
  },
  link(p, room) {
    box(p, oakDark, 0.24, 0.5, 0.79, 0.46, 0.8, 0.04);
    box(p, '#2a3a52', 0.24, 0.48, 0.8, 0.36, 0.7, 0.02);
    for (let i = 0; i < Math.min(4, room.edges); i++) beam(p, '#5a8ad0', v(0.5, 0.25 + i * 0.12, 0.86), v(0.7, 0.25 + i * 0.12, 0.86), 0.012);
    lantern(p, 0.62, 0.78, true);
  },
  branch(p, room) {
    beam(p, oakDark, v(0.24, 0.1, 0.88), v(0.24, 0.95, 0.88), 0.025);
    const ahead = room.ahead ?? 0, behind = room.behind ?? 0;
    if (room.ahead !== null) box(p, '#6fb15a', 0.4, 0.82, 0.88, 0.26, 0.08, 0.03).rotation.z = Math.min(0.4, ahead * 0.04);
    if (room.behind !== null) box(p, '#c9a25a', 0.08, 0.66, 0.88, 0.26, 0.08, 0.03).rotation.z = -Math.min(0.4, behind * 0.04);
    if (room.current) clothFlag(p, '#2f4f86', 0.3, 1.0, 0.88, 0.12, 0.14);
  },
  move(p, room) {
    box(p, oak, 0.2, 0.2, 0.88, 0.3, 0.2, 0.2);
    box(p, oakDark, 0.2, 0.31, 0.88, 0.32, 0.02, 0.22);
    if (!room.removed) box(p, oak, 0.52, 0.16, 0.88, 0.22, 0.14, 0.16);
  },
  street(p, room) {
    box(p, oakDark, 0.24, 0.5, 0.79, 0.44, 0.84, 0.04);
    box(p, room.folder ? '#3f5f78' : '#7d3b32', 0.24, 0.48, 0.8, 0.36, 0.72, 0.02);
    ball(p, brass, 0.36, 0.46, 0.815, 0.018);
  },
};

export function civicHouse(parent: T.Group, view: CivicView) {
  const header = group(parent);
  header.name = 'civic-house';
  // Street parcels already carry their disambiguated address. Only the
  // original landmarks need a new lintel above their rooms.
  const landmark = civicBuilding(view.civic.key);
  if (landmark) plate(header, view.civic.title, 0, 3.84, 1.08, 2.89, 0.356);
  const finish = themes[view.civic.theme];
  const shown = view.rooms.slice(0, 6);
  // Leave the ground-floor entrance open while the other five bays suffice.
  const slots = shown.length === 1 ? [1] : shown.length === 3 ? [0, 1, 2] : studySlots[shown.length - 1] ?? [];
  for (const [i, room] of shown.entries()) {
    const { x, y } = bayAt(slots[i]!);
    const bay = group(parent, x, y);
    bay.name = 'civic-room';
    bay.userData.civicRoom = room.id;
    const fittings = group(bay);
    shell(fittings, finish);
    fixtures[view.civic.theme](fittings);
    (furnish[room.kind] as (p: T.Object3D, room: CivicRoom) => void)(fittings, room);
    plate(fittings, room.title.length > 34 ? '…' + room.title.slice(-33) : room.title, 0, 1.39, 1.04, 1.85, .285);
    finishSurface(fittings, 'timber', mesh => [oak, oakDark, oakLight, walnut].includes(mesh.userData.tint));
    finishSurface(fittings, 'metal', mesh => [iron, brass, brassLight].includes(mesh.userData.tint));
    finishSurface(fittings, 'plaster', mesh => mesh.userData.tint === finish.wall);
    batch(fittings);
  }
  if (!shown.length) {
    const bay = group(parent, bayAt(1).x, bayAt(1).y);
    bay.name = 'civic-vacant';
    const fittings = group(bay);
    shell(fittings, finish);
    fixtures[view.civic.theme](fittings);
    desk(fittings, .18, .9);
    lantern(fittings, .46, .46, false);
    batch(fittings);
  }
  galleryLights(header);
  const facts = view.civic.facts.slice(0, 2);
  if (landmark) {
    facts.forEach((fact, i) => plate(header, fact, i ? 2.16 : -2.16, 3.84, 1.08, 1.26, .3, '#2f2a4a'));
  } else roofFacts(header, facts.map(title => ({ title }))).name = 'civic-facts';
}
