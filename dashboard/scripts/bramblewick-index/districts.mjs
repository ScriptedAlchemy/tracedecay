// Shared by the Git reader and the authorized standalone directory. Only the
// parcel number travels with a visible entry. A street page is never a unit
// of land. The planner needs neither source text nor a dependency graph.
//
// Every package holds one run of rows. Its folders take consecutive rows in
// depth-first order, so each folder and everything inside it is contiguous.
// A retained survey never moves a door. New files use the spare frontage of
// their folder, then the spare rows of their package, then an annex past the
// last row. Only a fresh survey, with no retained one to extend, replans.
//
// A path that leaves keeps its lot. Other files take free land, so the path
// returns to the same door after a branch switch, a stash or a partial listing.
// Past `reservation`, the lots gone longest are given up and built on again
// before the town grows.
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function hash(path) {
  let seed = 2166136261;
  for (let i = 0; i < path.length; i++) seed = Math.imul(seed ^ path.charCodeAt(i), 16777619);
  return seed >>> 0;
}

export const streetDoors = 12;
/** Rows between two creeks. A package that fits between them never spans one. */
export const bandRows = 8;
const frontage = streetDoors / 2;

// The first street of a package reserves its innermost lots for a square.
// Every door on that street carries the reservation above its lot number, so
// any page that shows one of those doors can lay out the same square.
const squareUnit = 2 ** 40;
const squareCode = (lots, side) => 2 * lots - 1 + side;
export function parcelLand(parcel) {
  const code = Math.floor(parcel / squareUnit);
  const slot = parcel % squareUnit;
  return code ? { slot, square: { lots: code + 1 >> 1, side: code % 2 ? -1 : 1 } } : { slot };
}

const manifests = new Set([
  'package.json', 'deno.json', 'deno.jsonc', 'jsr.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'setup.py',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'build.sbt', 'Package.swift', 'composer.json', 'mix.exs',
  'pubspec.yaml', 'dune-project', 'package.yaml', 'project.clj', 'deps.edn', 'rebar.config', 'Project.toml',
  'build.zig.zon', 'MODULE.bazel',
]);
const manifestType = /\.(?:csproj|fsproj|vbproj|vcxproj|gemspec|cabal|nimble|rockspec|xcodeproj)$/;

function directories(paths) {
  const owners = new Map();
  for (const path of paths) {
    let prefix = '';
    for (;;) {
      const sep = path.indexOf('/', prefix.length);
      const child = sep < 0 ? path : path.slice(0, sep);
      let owner = owners.get(prefix);
      if (!owner) {
        owner = { prefix, children: new Map() };
        owners.set(prefix, owner);
      }
      owner.children.set(child, (owner.children.get(child) ?? 0) + 1);
      if (sep < 0) break;
      prefix = child + '/';
    }
  }
  // Each prefix ends in its separator, so this order keeps every subtree together.
  return [...owners.values()].sort((a, b) => order(a.prefix, b.prefix));
}

function* ancestors(prefix) {
  for (let end = prefix.indexOf('/'); end >= 0; end = prefix.indexOf('/', end + 1)) yield prefix.slice(0, end + 1);
}

// A manifest marks a package. Without one at the root, a top folder that
// contains no manifest is its own package. The root always holds the rest.
function packageRoots(paths) {
  const roots = new Set(['']), covered = new Set(), folders = new Set();
  let rooted = false;
  for (const path of paths) {
    const cut = path.lastIndexOf('/') + 1;
    const top = path.slice(0, path.indexOf('/') + 1);
    if (top) folders.add(top);
    if (!manifests.has(path.slice(cut)) && !manifestType.test(path)) continue;
    roots.add(path.slice(0, cut));
    if (top) covered.add(top);
    else rooted = true;
  }
  if (!rooted) for (const top of folders) if (!covered.has(top)) roots.add(top);
  return roots;
}

const widthOf = files => files >= 100 ? 3 : files >= 6 ? 2 : 1;
function frontages(names, children, taken) {
  const lots = [];
  let row = 0, end = [...taken];
  for (const name of names) {
    const width = widthOf(children.get(name));
    if (Math.min(...end) + width > frontage) {
      row++;
      end = [0, 0];
    }
    let side = hash(name) & 1;
    if (end[side] > end[1 - side] + 1 || end[side] + width > frontage) side = 1 - side;
    lots.push({ name, row, door: (end[side] + Math.floor(width / 2)) * 2 + side, width });
    end[side] += width;
  }
  return { lots, row, end };
}

// Leave a quarter of the frontage vacant for the folder's next files.
const roomFor = (rows, end) =>
  Math.max(rows, Math.ceil(((rows - 1) * streetDoors + end[0] + end[1]) * 1.25 / streetDoors));

/**
 * Present and departed paths that hold lots, as a multiple of the most ever
 * present together. A whole checkout can leave and return, and a listing that
 * misses files does not change the count.
 */
const reservation = 2;
/** The most paths a survey remembers, so that its saved form stays within the reader's cache. */
const memory = 160_000;

const rowOf = parcel => Math.floor(parcel % squareUnit / streetDoors);
/** Merge touching runs of rows, lowest first. */
function joined(runs) {
  const merged = [];
  for (const [from, to] of runs.filter(([from, to]) => from < to).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && last[1] >= from) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}
const copied = street => ({ ...street, end: [...street.end], ...(street.land && { land: [...street.land] }),
  ...(street.wide && { wide: [...street.wide] }), ...(street.runs && { runs: street.runs.map(run => [...run]) }), ...(street.free && { free: [...street.free] }) });

export function districtPlan(paths) {
  return districtSurvey(paths).parcels;
}

/**
 * `key` names departed paths, which a saved survey knows only by digest. A
 * `keyed` previous survey uses it for the paths that were present too.
 */
export function districtSurvey(paths, { previous, history = [], key = path => path } = {}) {
  const parcels = new Map();
  const streets = new Map();
  const vacant = [];
  let next = previous?.next ?? 0;
  const census = [...paths];
  const batches = history.map(batch => [...batch]);
  const packages = packageRoots([...batches, census].flat());
  const live = directories(census);
  // Departed doors and streets, longest gone first, and rows nothing holds any more.
  const gone = new Map(previous?.gone), closed = new Map();
  for (const [id, street] of previous?.closed ?? []) closed.set(id, copied(street));
  let freed = joined((previous?.freed ?? []).map(run => [...run]));
  const present = live.reduce((sum, { children }) => sum + children.size, 0);
  const peak = Math.max(present, previous?.peak ?? 0, previous?.parcels.size ?? 0);
  if (previous) {
    /** Carry over what is still present or has returned. The rest departs. */
    const resume = (names, before, departed, present) => {
      const seen = new Set();
      for (const name of names) {
        const id = previous.keyed ? key(name) : name;
        if (before.has(id)) {
          seen.add(id);
          present.set(name, before.get(id));
        } else if (departed.size) {
          const left = previous.keyed ? id : key(name);
          if (!departed.has(left)) continue;
          present.set(name, departed.get(left));
          departed.delete(left);
        }
      }
      if (seen.size < before.size) for (const [id, held] of before)
        if (!seen.has(id)) departed.set(previous.keyed ? id : key(id), held);
    };
    resume(live.map(({ prefix }) => prefix), previous.streets, closed, streets);
    resume(live.flatMap(({ children }) => [...children.keys()]), previous.parcels, gone, parcels);
    for (const { prefix, children } of live) {
      const held = streets.get(prefix);
      if (!held) continue;
      const street = copied(held);
      // Surveys saved by earlier releases do not say which rows a street holds.
      street.runs ??= joined([[street.row, street.limit], ...[...children.keys()].flatMap(name => {
        const row = parcels.has(name) && rowOf(parcels.get(name));
        return row === false ? [] : [[row, row + 1]];
      })]);
      streets.set(prefix, street);
    }
    release();
  }

  /** Give up the lots gone longest once more are reserved than the town may keep. */
  function release() {
    let excess = gone.size + present - Math.min(reservation * peak, memory);
    if (excess <= 0) return;
    const owners = new Map();
    for (const street of [...streets.values(), ...closed.values()])
      for (const [from, to] of street.runs ?? []) for (let row = from; row < to; row++) owners.set(row, street);
    for (const [id, parcel] of gone) {
      if (!excess--) break;
      gone.delete(id);
      const street = owners.get(rowOf(parcel));
      if (street) (street.free ??= []).push(parcel);
    }
    const reserved = new Set(Array.from(gone.values(), parcel => owners.get(rowOf(parcel))));
    for (const [id, street] of closed) if (!reserved.has(street)) {
      closed.delete(id);
      freed.push(...street.runs ?? [], ...(street.land ? [street.land] : []));
    }
    freed = joined(freed);
  }

  /** Rows given up earlier, as near as possible. Like a new package, a short run never spans a creek. */
  function reclaim(rows, near) {
    let start, chosen;
    for (const run of freed) {
      const room = bandRows - run[0] % bandRows;
      const from = rows <= bandRows && room < rows ? run[0] + room : run[0];
      if (from + rows > run[1] || (chosen && Math.abs(from - near) >= Math.abs(start - near))) continue;
      [start, chosen] = [from, run];
    }
    if (chosen) freed = joined([...freed.filter(run => run !== chosen), [chosen[0], start], [start + rows, chosen[1]]]);
    return start;
  }

  // Keep a package between two creeks when it fits. Smaller packages later in
  // the same survey can use the rows this skips.
  function reserve(rows) {
    const reclaimed = reclaim(rows, 0);
    if (reclaimed !== undefined) return reclaimed;
    const gap = vacant.find(gap => gap.rows >= rows);
    if (gap) {
      const { row } = gap;
      gap.row += rows;
      gap.rows -= rows;
      return row;
    }
    const room = bandRows - next % bandRows;
    if (room < rows && room < bandRows) {
      vacant.push({ row: next, rows: room });
      next += room;
    }
    const row = next;
    next += rows;
    return row;
  }

  // Land already held wins over a manifest that arrived later.
  function holder(prefix) {
    for (const root of ancestors(prefix)) {
      const street = streets.get(root);
      if (street ? street.land : packages.has(root)) return root;
    }
    return '';
  }

  // An avenue holds as many terraces as lie between two creeks. A folder that
  // fills two of them starts on a new one, so a huge package branches by folder.
  function openAvenues(root, estate) {
    const subtree = new Map();
    for (const { prefix, rows } of estate)
      for (const folder of ancestors(prefix)) subtree.set(folder, (subtree.get(folder) ?? 0) + rows);
    let row = 0;
    for (const street of estate) {
      const past = row % bandRows;
      if (past && street.prefix !== root && subtree.get(street.prefix) >= 2 * bandRows) street.gap = bandRows - past;
      row += (street.gap ?? 0) + street.rows;
    }
  }

  function settle(owners) {
    const folders = new Set(owners.map(owner => owner.prefix));
    const estates = new Map();
    for (const { prefix, children } of owners) {
      const names = [...children.keys()].filter(name => !parcels.has(name)).sort((a, b) =>
        Number(folders.has(b + '/')) - Number(folders.has(a + '/')) || order(a, b));
      let street = streets.get(prefix), square;
      if (street?.free) {
        // Take the tightest lot, then the nearest.
        const wide = new Map(street.wide);
        const free = street.free.map(parcel => ({ parcel, slot: parcel % squareUnit, width: wide.get(parcel % squareUnit) ?? 1 }))
          .sort((a, b) => a.width - b.width || a.slot - b.slot);
        for (let i = 0; i < names.length;) {
          const fit = free.findIndex(({ width }) => width >= widthOf(children.get(names[i])));
          if (fit < 0) i++;
          else parcels.set(names.splice(i, 1)[0], free.splice(fit, 1)[0].parcel);
        }
        street.free = free.length ? free.map(({ parcel }) => parcel) : undefined;
      }
      if (!names.length) continue;
      if (!street && packages.has(prefix)) {
        const files = [...children.values()].reduce((sum, count) => sum + count, 0);
        const lots = files >= 120 ? 3 : files >= 12 ? 2 : 1;
        // The first door faces the square from across the street.
        square = { lots, side: 1 - (hash(names[0]) & 1) };
      }
      const taken = street ? street.end : [0, 0];
      if (square) taken[square.side] = square.lots;
      const plan = frontages(names, children, taken);
      const spare = street ? street.limit - street.row - 1 : -1;
      const extra = Math.max(0, plan.row - spare);
      const root = holder(prefix);
      const estate = estates.get(root) ?? [];
      estate.push({ prefix, street, square, plan, spare, rows: extra && roomFor(extra, plan.end) });
      estates.set(root, estate);
    }
    // Shallow packages settle nearest the coast, however large their siblings are.
    const depth = root => root.split('/').length;
    for (const [root, estate] of [...estates].sort(([a], [b]) => depth(a) - depth(b) || order(a, b))) {
      if (!streets.get(root)?.land) openAvenues(root, estate);
      let land = streets.get(root)?.land;
      const sum = () => estate.reduce((sum, { rows, gap = 0, from }) => from === undefined ? sum + gap + rows : sum, 0);
      if (land && freed.length && land[1] - land[0] < sum())
        for (const item of estate) if (item.rows) item.from = reclaim(item.rows, item.street?.row ?? land[0]);
      const need = sum();
      if (!land || land[1] - land[0] < need) {
        const rows = need + Math.max(1 + (need >> 3), land ? 3 : 0);
        const row = reserve(rows);
        land = [row, row + rows];
      }
      let [row] = land;
      for (const { prefix, street, square, plan, spare, rows, gap = 0, from: reclaimed } of estate) {
        const from = reclaimed ?? row + gap;
        const at = step => step <= spare ? street.row + step : from + step - spare - 1;
        const code = square && squareCode(square.lots, square.side);
        const head = square ? { row: at(0), code } : street?.square;
        const wide = [...street?.wide ?? []];
        for (const { name, row: step, door, width } of plan.lots) {
          const row = at(step);
          if (width > 1) wide.push([row * streetDoors + door, width]);
          parcels.set(name, row * streetDoors + door + (head?.row === row ? head.code * squareUnit : 0));
        }
        streets.set(prefix, { ...street, row: at(plan.row), end: plan.end,
          limit: rows ? from + rows : street.limit, ...(head && { square: head }), ...(wide.length && { wide }),
          runs: rows ? joined([...street?.runs ?? [], [reclaimed ?? row, from + rows]]) : street.runs });
        if (reclaimed === undefined) row = from + rows;
      }
      streets.get(root).land = [row, land[1]];
    }
  }

  // Reconstruct occupied lots before admitting newer streets. Retired paths
  // keep their lots but must never appear in the current survey.
  for (const batch of batches) settle(directories(batch));
  settle(live);
  if (batches.length) {
    const active = new Set();
    for (const { prefix, children } of live) {
      active.add(prefix);
      for (const name of children.keys()) active.add(name);
    }
    for (const [prefix, street] of streets) if (!active.has(prefix)) {
      streets.delete(prefix);
      closed.set(key(prefix), street);
    }
    for (const [name, parcel] of parcels) if (!active.has(name)) {
      parcels.delete(name);
      gone.set(key(name), parcel);
    }
    release();
  }
  return { parcels, streets, next, gone, closed, freed, peak };
}
