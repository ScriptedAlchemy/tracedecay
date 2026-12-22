// Shared by the Git reader and the authorized standalone directory. Only the
// parcel number travels with a visible entry. A street page is never a unit
// of land. The planner needs neither source text nor a dependency graph.
//
// Only a file holds a lot. A folder is the rows its files and subfolders stand
// on, and is entered at its first row. Every package holds one run of rows. Its
// folders take consecutive rows in depth-first order, own files first, so each
// folder and everything inside it is contiguous.
// A retained survey never moves a door. New files use the spare frontage of
// their folder, then the spare rows of their package, then an annex past the
// last row. Only a fresh survey, with no retained one to extend, replans.
//
// A path that leaves keeps its lot. Other files take free land, so the path
// returns to the same door after a branch switch, a stash or a partial listing.
// Past `reservation`, the lots gone longest are given up and built on again
// before the town grows.
// Hidden names stand after the others at every level, as each folder lists them.
const rank = path => path.replace(/(^|\/)\./g, '$1\uffff');
function inWalkingOrder(rows, path = row => row) {
  return rows.map(row => [rank(path(row)), row]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
}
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
    for (let end = 0; ; ) {
      const prefix = path.slice(0, end);
      let owner = owners.get(prefix);
      if (!owner) owners.set(prefix, owner = { prefix, files: new Set(), total: 0 });
      owner.total++;
      const sep = path.indexOf('/', end);
      if (sep < 0) {
        owner.files.add(path);
        break;
      }
      end = sep + 1;
    }
  }
  // Each prefix ends in its separator, so this order keeps every subtree together.
  return inWalkingOrder([...owners.values()], ({ prefix }) => prefix);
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

function frontages(names, taken) {
  const lots = [];
  let row = 0, end = [...taken];
  for (const name of names) {
    if (Math.min(...end) >= frontage) {
      row++;
      end = [0, 0];
    }
    let side = hash(name) & 1;
    if (end[side] > end[1 - side] + 1 || end[side] >= frontage) side = 1 - side;
    lots.push({ name, row, door: end[side]++ * 2 + side });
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
/** How many paths may hold lots before the ones gone longest give theirs up. */
export const lotLimit = peak => Math.min(reservation * peak, memory);

/** The most a hill rises. Between two lanes it climbs a quarter of this. */
const hillTop = 6;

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
const copied = street => ({ ...street, ...(street.end && { end: [...street.end] }), ...(street.land && { land: [...street.land] }),
  ...(street.runs && { runs: street.runs.map(run => [...run]) }), ...(street.free && { free: [...street.free] }) });

export function districtPlan(paths) {
  return districtSurvey(paths).parcels;
}

/**
 * `key` names departed paths, which a saved survey knows only by digest. A
 * `keyed` previous survey uses it for the paths that were present too.
 * `held` says which departed names still stand in another worktree. Their lots are never given up.
 */
export function districtSurvey(paths, { previous, history = [], key = path => path, held = () => false } = {}) {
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
  const hills = (previous?.hills ?? []).map(hill => [...hill]);
  let freed = joined((previous?.freed ?? []).map(run => [...run]));
  const present = live.reduce((sum, { files }) => sum + files.size, 0);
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
    resume(live.flatMap(({ files }) => [...files]), previous.parcels, gone, parcels);
    for (const { prefix } of live) if (streets.has(prefix)) streets.set(prefix, copied(streets.get(prefix)));
    release();
  }

  /** Give up the lots gone longest once more are reserved than the town may keep. */
  function release() {
    let excess = gone.size + present - lotLimit(peak);
    if (excess <= 0) return;
    const owners = new Map();
    for (const street of [...streets.values(), ...closed.values()])
      for (const [from, to] of street.runs ?? []) for (let row = from; row < to; row++) owners.set(row, street);
    for (const [id, parcel] of gone) {
      if (!excess) break;
      if (held(id)) continue;
      excess--;
      gone.delete(id);
      const street = owners.get(rowOf(parcel));
      if (street) (street.free ??= []).push(parcel);
    }
    const reserved = new Set(Array.from(gone.values(), parcel => owners.get(rowOf(parcel))));
    // A package without files of its own keeps its land for as long as the street it is entered by.
    const kept = street => reserved.has(street) || street.via !== undefined && reserved.has(owners.get(street.via));
    for (const [id, street] of closed) if (!kept(street)) {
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
    const subtree = new Map(), extent = new Map();
    for (const { prefix, rows } of estate)
      for (const folder of ancestors(prefix)) subtree.set(folder, (subtree.get(folder) ?? 0) + rows);
    let row = 0;
    for (const street of estate) {
      const past = row % bandRows, folders = [...ancestors(street.prefix)];
      if (past && street.prefix !== root && subtree.get(street.prefix) >= 2 * bandRows) street.gap = bandRows - past;
      row += street.gap ?? 0;
      for (const folder of folders) extent.set(folder, [extent.get(folder)?.[0] ?? row, row + street.rows]);
      row += street.rows;
    }
    return extent;
  }

  /**
   * A large neighbourhood sits on a hill of its own. Its share of the checkout
   * decides, never its depth. A folder too large for one hill leaves that to the
   * folders inside it, and small folders stand on the ground they share.
   * The ground is shaped once, when it is first built on. Nothing raises or
   * lowers it later, however the folder grows, so every door keeps its height.
   */
  function raise(estate, row, extent) {
    const cells = next / bandRows, smallest = Math.max(2, Math.ceil(cells / 100)), largest = Math.max(6, Math.ceil(cells / 6));
    const chosen = new Set();
    // A block at either end belongs to whichever neighbour fills most of it.
    function hill(from, to) {
      const first = Math.round((row + from) / bandRows), end = Math.round((row + to) / bandRows), share = Math.max(1, (end - first) / smallest);
      hills.push([first, end, Math.min(hillTop, hillTop / 2 + Math.round(hillTop * Math.log(share) / Math.log(largest / smallest)) / 2)]);
    }
    for (const { prefix, rows } of estate) {
      const parts = [...ancestors(prefix)].map(folder => ({ folder, from: extent.get(folder)[0], to: extent.get(folder)[1] }));
      if (parts.some(({ folder }) => chosen.has(folder))) continue;
      // The street of a folder too large for one hill can still be a large part by itself.
      const own = parts.at(-1)?.from ?? 0;
      const part = [...parts, { folder: prefix, from: own, to: own + rows, street: true }].find(({ from, to, street }) =>
        to - from >= 2 * bandRows && Math.ceil((to - from) / bandRows) >= smallest && (street || Math.ceil((to - from) / bandRows) <= largest));
      if (!part) continue;
      if (!part.street) chosen.add(part.folder);
      hill(part.from, part.to);
    }
  }

  function settle(owners) {
    const estates = new Map(), totals = new Map(owners.map(({ prefix, total }) => [prefix, total]));
    const bare = [];
    for (const { prefix, files } of owners) {
      const names = inWalkingOrder([...files].filter(name => !parcels.has(name)));
      const street = streets.get(prefix);
      if (street?.free && names.length) {
        const free = street.free.sort((a, b) => a % squareUnit - b % squareUnit);
        for (const name of names.splice(0, free.length)) parcels.set(name, free.shift());
        if (!free.length) delete street.free;
      }
      if (!names.length) {
        if (!street) bare.push(prefix);
        continue;
      }
      const root = holder(prefix);
      const estate = estates.get(root) ?? [];
      // The first street of a new package holds its square, whichever folder lives there.
      let square;
      if (!estate.length && !streets.get(root)?.land) {
        const files = totals.get(root);
        // The first door faces the square from across the street.
        square = { lots: files >= 120 ? 3 : files >= 12 ? 2 : 1, side: 1 - (hash(names[0]) & 1) };
      }
      const open = street?.limit !== undefined;
      const taken = open ? street.end : [0, 0];
      if (square) taken[square.side] = square.lots;
      const plan = frontages(names, taken);
      const spare = open ? street.limit - street.row - 1 : -1;
      const extra = Math.max(0, plan.row - spare);
      estate.push({ prefix, street, square, plan, spare, rows: extra && roomFor(extra, plan.end) });
      estates.set(root, estate);
    }
    // A folder of folders has no street. It is remembered for its package's land and its entrance.
    for (const prefix of bare) streets.set(prefix, {});
    // Shallow packages settle nearest the coast, however large their siblings are.
    const depth = root => root.split('/').length, before = next, fresh = [];
    for (const [root, estate] of inWalkingOrder([...estates], ([root]) => root).sort(([a], [b]) => depth(a) - depth(b))) {
      const extent = !streets.get(root)?.land && openAvenues(root, estate);
      let land = streets.get(root)?.land;
      const sum = () => estate.reduce((sum, { rows, gap = 0, from }) => from === undefined ? sum + gap + rows : sum, 0);
      if (land && freed.length && land[1] - land[0] < sum())
        for (const item of estate) if (item.rows) item.from = reclaim(item.rows, item.street?.row ?? land[0]);
      const need = sum();
      if (!land || land[1] - land[0] < need) {
        const rows = need + Math.max(1 + (need >> 3), land ? 3 : 0);
        const row = reserve(rows);
        land = [row, row + rows];
        // Land given up or skipped earlier already has its shape.
        if (extent && row >= before) fresh.push([estate, row, extent]);
      }
      let [row] = land;
      for (const { prefix, street, square, plan, spare, rows, gap = 0, from: reclaimed } of estate) {
        const from = reclaimed ?? row + gap;
        const at = step => step <= spare ? street.row + step : from + step - spare - 1;
        const code = square && squareCode(square.lots, square.side);
        const head = square ? { row: at(0), code } : street?.square;
        for (const { name, row: step, door } of plan.lots) {
          const row = at(step);
          parcels.set(name, row * streetDoors + door + (head?.row === row ? head.code * squareUnit : 0));
        }
        streets.set(prefix, { ...street, row: at(plan.row), end: plan.end,
          limit: rows ? from + rows : street.limit, ...(head && { square: head }),
          gate: street?.gate ?? at(0), runs: rows ? joined([...street?.runs ?? [], [reclaimed ?? row, from + rows]]) : street.runs });
        if (reclaimed === undefined) row = from + rows;
      }
      streets.get(root).land = [row, land[1]];
    }
    for (const ground of fresh) raise(...ground);
  }

  // Reconstruct occupied lots before admitting newer streets. Retired paths
  // keep their lots but must never appear in the current survey.
  for (const batch of batches) settle(directories(batch));
  settle(live);
  if (batches.length) {
    const active = new Set();
    for (const { prefix, files } of live) {
      active.add(prefix);
      for (const name of files) active.add(name);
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
  return { parcels, streets, entrances: entrancesOf(live, streets), hills, next, gone, closed, freed, peak };
}

/**
 * Where each folder is entered: the first row its own files took. A folder of
 * folders shares the first entrance inside it, so no gate ever stands on an
 * empty street, and it keeps that one while the street lasts.
 */
function entrancesOf(live, streets) {
  const entrances = new Map(), at = new Map(), nearest = new Map();
  // Children come before their folder.
  for (const { prefix, files } of live.toReversed()) {
    const street = streets.get(prefix), path = prefix.slice(0, -1);
    let entrance;
    if (files.size) at.set(street.gate, entrance = { path, row: street.gate });
    else {
      const kept = at.get(street.via);
      entrance = kept && (kept.path + '/').startsWith(prefix) ? kept : nearest.get(path);
      street.via ??= entrance.row;
    }
    entrances.set(path, entrance);
    const owner = path && folderOf(path);
    if (path && !(nearest.get(owner)?.row < entrance.row)) nearest.set(owner, entrance);
  }
  return entrances;
}

/** A folder's entries in the order their doors stand, own files first, so a page is a stretch of street. */
export function inStreetOrder({ parcels, entrances }, entries) {
  const at = ({ path, folder }) => folder ? entrances.get(path).row : parcels.get(path) % squareUnit;
  return entries.sort((a, b) => Number(a.folder) - Number(b.folder) || at(a) - at(b) || (a.path < b.path ? -1 : 1));
}

const folderOf = path => path.slice(0, Math.max(0, path.lastIndexOf('/')));
/** Subfolders a gate names, and entries beside a folder that its links can lead to. */
const wayLimit = 12, besideLimit = 11;

/**
 * What stands at the entrance of a directory's own street. Folders that begin
 * on the same street are named together, outermost first. The checkout itself
 * has a street but no gate, so nothing begins there. The streets before and
 * after it let a walker's surroundings load in the order they stand.
 */
export function neighbourhood({ parcels, streets, entrances }, directory) {
  const entrance = entrances.get(directory);
  if (entrance?.path !== directory) return;
  const begins = [], shared = [directory];
  for (let path = directory; path; path = folderOf(path)) {
    if (entrances.get(path) !== entrance) break;
    begins.unshift(path);
    if (entrances.get(folderOf(path)) === entrance) shared.push(folderOf(path));
  }
  const ways = [], beside = [], chain = new Set(begins), parents = new Set(shared);
  let previous, next;
  for (const [path, other] of entrances) {
    if (path && !chain.has(path) && parents.has(folderOf(path))) ways.push({ path, entrance: other });
    if (other.row < entrance.row && !(previous?.row >= other.row)) previous = other;
    if (other.row > entrance.row && !(next?.row <= other.row)) next = other;
  }
  ways.sort((a, b) => a.entrance.row - b.entrance.row);
  // A folder that is alone in its parent holds the same files, so look beside the parent.
  for (const path of begins.toReversed()) {
    const owner = folderOf(path), prefix = owner && owner + '/';
    for (const other of entrances.keys()) if (other && other !== path && folderOf(other) === owner) beside.push({ path: other, folder: true });
    for (const other of parcels.keys())
      if (other.startsWith(prefix) && other.indexOf('/', prefix.length) < 0) beside.push({ path: other, folder: false });
    if (beside.length) break;
  }
  let district = '';
  for (const root of ancestors(directory + '/')) if (streets.get(root)?.land) district = root.slice(0, -1);
  return { row: entrance.row, begins, district, civic: !!streets.get(directory && directory + '/').square,
    ways: ways.slice(0, wayLimit), further: Math.max(0, ways.length - wayLimit), beside: beside.slice(0, besideLimit),
    ...(previous && { previous }), ...(next && { next }) };
}
