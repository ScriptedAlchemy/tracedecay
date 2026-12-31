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
type Sides = [left: number, right: number];
/** Rows, as the first and the one past the last. */
export type Run = [from: number, to: number];

export type PackageSquare = { readonly lots: number; readonly side: number };
/**
 * The row where a folder is entered, and the innermost folder entered there. A `post`
 * marks the street of a folder's own files where its gate stands elsewhere.
 */
export type Entrance = { readonly path: string; readonly row: number; readonly post?: boolean };
/** A folder without files of its own has no rows. It may still hold a package's land. */
export type DistrictStreet = {
  readonly row?: number;
  /** First row past this folder's own run. */
  readonly limit?: number;
  readonly end?: Readonly<Sides>;
  /** Where this folder is entered, for good. A folder of folders shares the first gate inside it. */
  readonly gate?: number;
  /** The first row of its own files, if the folder was already entered elsewhere when they came. */
  readonly post?: number;
  /** The square of a package, on its first street. */
  readonly square?: { readonly row: number; readonly code: number };
  /** Spare rows held by a package, on the street of its root folder. */
  readonly land?: Readonly<Run>;
  /** Every run of rows this folder's doors may use. */
  readonly runs?: readonly Readonly<Run>[];
  /** Lots of long departed files that the folder's next files take first. */
  readonly free?: readonly number[];
};
/** Blocks of `bandRows` rows, as [first, past the last, how far they rise]. */
export type Hill = readonly [first: number, end: number, rise: number];
export type DistrictSurvey = {
  /** One lot for every file. */
  readonly parcels: ReadonlyMap<string, number>;
  readonly streets: ReadonlyMap<string, DistrictStreet>;
  /** One entrance for every folder. Folders that begin on the same street share it. */
  readonly entrances: ReadonlyMap<string, Entrance>;
  /** The first row of a folder's own files, where no gate leads. */
  readonly posts: ReadonlyMap<string, number>;
  /** Raised ground. A block keeps the height it was first built at. */
  readonly hills: readonly Hill[];
  readonly next: number;
  /** Lots and streets kept for departed paths, longest gone first, by `key`. */
  readonly gone: ReadonlyMap<string, number>;
  readonly closed: ReadonlyMap<string, DistrictStreet>;
  /** Runs of rows that were given up and are built on before the town grows. */
  readonly freed: readonly Readonly<Run>[];
  /** The most files ever present together. It bounds `gone`. */
  readonly peak: number;
  /** Only a saved survey is. */
  readonly keyed?: never;
};
/** A survey read back from storage, which names every path by its `key` and leaves entrances to be found again. */
export type SavedDistrictSurvey = Omit<DistrictSurvey, 'entrances' | 'posts' | 'keyed'> & { readonly keyed: true };
/** What stands at the entrance of one folder's own street. */
export type Neighbourhood = {
  readonly row: number; readonly post?: boolean; readonly begins: readonly string[]; readonly district: string; readonly civic: boolean;
  readonly ways: readonly { readonly path: string; readonly entrance: Entrance }[]; readonly further: number;
  readonly beside: readonly { readonly path: string; readonly folder: boolean }[];
  readonly previous?: Entrance; readonly next?: Entrance;
};
export type SurveyOptions = {
  readonly previous?: DistrictSurvey | SavedDistrictSurvey;
  readonly history?: readonly Iterable<string>[];
  /** Names a departed path. It must stay the same for as long as the survey is retained. */
  readonly key?: (path: string) => string;
  /** Departed names that still stand in another worktree. Their lots are never given up. */
  readonly held?: (name: string) => boolean;
};

/** A street while it is planned. */
type Lane = Omit<DistrictStreet, 'gate' | 'end' | 'land' | 'runs' | 'free'> & { gate?: number; end?: Sides; land?: Run; runs?: Run[]; free?: number[] };
/** A folder and the files that are its own. */
type Owner = { readonly prefix: string; readonly files: Set<string>; total: number };
type Frontage = { readonly lots: readonly { readonly name: string; readonly row: number; readonly door: number }[]; readonly row: number; readonly end: Sides };
/** What one folder needs in this round: lots on its street, and `rows` past the ones it has to `spare`. */
type Estate = {
  readonly prefix: string; readonly street: Lane | undefined; readonly square: PackageSquare | undefined;
  readonly plan: Frontage; readonly spare: number; readonly rows: number; gap?: number; from?: number | undefined;
};
/** New land of a package, with the rows each folder took on it. An annex knows its `end`. */
type Ground = { readonly root: string; readonly placed: (readonly [prefix: string, from: number, to: number])[]; readonly end?: number };

// Hidden names stand after the others at every level, as each folder lists them.
const rank = (path: string) => path.replace(/(^|\/)\./g, '$1\uffff');
function inWalkingOrder<Row>(rows: readonly Row[], path = (row: Row) => row as string) {
  return rows.map(row => [rank(path(row)), row] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
}
function hash(path: string) {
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
export const squareUnit = 2 ** 40;
const squareCode = (lots: number, side: number) => 2 * lots - 1 + side;
export function parcelLand(parcel: number): { readonly slot: number; readonly square?: PackageSquare } {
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

function directories(paths: Iterable<string>) {
  const owners = new Map<string, Owner>();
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

function* ancestors(prefix: string) {
  for (let end = prefix.indexOf('/'); end >= 0; end = prefix.indexOf('/', end + 1)) yield prefix.slice(0, end + 1);
}

// A manifest marks a package. Without one at the root, a top folder that
// contains no manifest is its own package. The root always holds the rest.
function packageRoots(paths: Iterable<string>) {
  const roots = new Set(['']), covered = new Set<string>(), folders = new Set<string>();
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

function frontages(names: readonly string[], taken: Readonly<Sides>): Frontage {
  const lots: Frontage['lots'][number][] = [];
  let row = 0, end: Sides = [...taken];
  for (const name of names) {
    if (Math.min(...end) >= frontage) {
      row++;
      end = [0, 0];
    }
    let side = hash(name) & 1;
    if (end[side]! > end[1 - side]! + 1 || end[side]! >= frontage) side = 1 - side;
    lots.push({ name, row, door: end[side]!++ * 2 + side });
  }
  return { lots, row, end };
}

// Leave a quarter of the frontage vacant for the folder's next files.
const roomFor = (rows: number, end: Readonly<Sides>) =>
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
export const lotLimit = (peak: number) => Math.min(reservation * peak, memory);

/** The most a hill rises. Its steepest road climbs one in five. */
const hillTop = 12;
/** A survey reply carries every hill. Ground past this many stays level. */
const hillLimit = 255;

const rowOf = (parcel: number) => Math.floor(parcel % squareUnit / streetDoors);
/** Merge touching runs of rows, lowest first. */
function joined(runs: readonly Readonly<Run>[]) {
  const merged: Run[] = [];
  for (const [from, to] of runs.filter(([from, to]) => from < to).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && last[1] >= from) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}
const byName = ([a]: readonly [string, unknown], [b]: readonly [string, unknown]) => a < b ? -1 : a > b ? 1 : 0;
/** The spread keeps the read-only types, though every list in it is a copy. */
const copied = (street: DistrictStreet) => ({ ...street, ...(street.end && { end: [...street.end] }), ...(street.land && { land: [...street.land] }),
  ...(street.runs && { runs: street.runs.map(run => [...run]) }), ...(street.free && { free: [...street.free] }) }) as Lane;

export function districtPlan(paths: Iterable<string>) {
  return districtSurvey(paths).parcels;
}

/**
 * `key` names departed paths, which a saved survey knows only by digest. A
 * `keyed` previous survey uses it for the paths that were present too.
 * `held` says which departed names still stand in another worktree. Their lots are never given up.
 */
export function districtSurvey(paths: Iterable<string>, { previous, history = [], key = path => path, held = () => false }: SurveyOptions = {}): DistrictSurvey {
  const parcels = new Map<string, number>();
  const streets = new Map<string, Lane>();
  const vacant: { row: number; rows: number }[] = [];
  let next = previous?.next ?? 0;
  const census = [...paths];
  const batches = history.map(batch => [...batch]);
  const packages = packageRoots([...batches, census].flat());
  const live = directories(census);
  // Departed doors and streets, longest gone first, and rows nothing holds any more.
  const gone = new Map(previous?.gone), closed = new Map<string, Lane>();
  for (const [id, street] of previous?.closed ?? []) closed.set(id, copied(street));
  const hills = (previous?.hills ?? []).map((hill): Hill => [...hill]);
  let freed = joined((previous?.freed ?? []).map((run): Run => [...run]));
  const present = live.reduce((sum, { files }) => sum + files.size, 0);
  const peak = Math.max(present, previous?.peak ?? 0, previous?.parcels.size ?? 0);
  if (previous) {
    /** Carry over what is still present or has returned. The rest departs. */
    const resume = <Held>(names: Iterable<string>, before: ReadonlyMap<string, Held>, departed: Map<string, Held>, present: Map<string, Held>) => {
      const seen = new Set<string>();
      for (const name of names) {
        const id = previous.keyed ? key(name) : name;
        if (before.has(id)) {
          seen.add(id);
          present.set(name, before.get(id)!);
        } else if (departed.size) {
          const left = previous.keyed ? id : key(name);
          if (!departed.has(left)) continue;
          present.set(name, departed.get(left)!);
          departed.delete(left);
        }
      }
      // Those that leave together are given up in one order, whatever order they were listed in.
      if (seen.size < before.size) for (const [id, held] of [...before].filter(([id]) => !seen.has(id))
        .map(([id, held]) => [previous.keyed ? id : key(id), held] as const).sort(byName)) departed.set(id, held);
    };
    // A street that departs can still get lots back below, so none of them is shared with the caller's survey.
    resume(live.map(({ prefix }) => prefix), new Map(Array.from(previous.streets, ([id, street]) => [id, copied(street)] as const)), closed, streets);
    resume(live.flatMap(({ files }) => [...files]), previous.parcels, gone, parcels);
    release();
  }

  /** Give up the lots gone longest once more are reserved than the town may keep. */
  function release() {
    let excess = gone.size + present - lotLimit(peak);
    if (excess <= 0) return;
    // No row is `undefined`, so nobody owns the gate of a street without one.
    const owners = new Map<number | undefined, Lane>();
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
    // A gate never moves, so the lane it stands on stays as long as any folder entered there.
    const kept = new Set([...streets.values(), ...Array.from(gone.values(), parcel => owners.get(rowOf(parcel)))]);
    for (const street of kept) if (owners.has(street?.gate)) kept.add(owners.get(street!.gate));
    for (const [id, street] of closed) if (!kept.has(street) && !kept.has(owners.get(street.gate))) {
      closed.delete(id);
      freed.push(...street.runs ?? [], ...(street.land ? [street.land] : []));
    }
    freed = joined(freed);
  }

  /** Rows given up earlier, as near as possible. Like a new package, a short run never spans a creek. */
  function reclaim(rows: number, near: number) {
    let start: number | undefined, chosen: Run | undefined;
    for (const run of freed) {
      const room = bandRows - run[0] % bandRows;
      const from = rows <= bandRows && room < rows ? run[0] + room : run[0];
      if (from + rows > run[1] || (chosen && Math.abs(from - near) >= Math.abs(start! - near))) continue;
      [start, chosen] = [from, run];
    }
    if (chosen) freed = joined([...freed.filter(run => run !== chosen), [chosen[0], start!], [start! + rows, chosen[1]]]);
    return start;
  }

  // Keep a package between two creeks when it fits. Smaller packages later in
  // the same survey can use the rows this skips.
  function reserve(rows: number) {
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
  function holder(prefix: string) {
    for (const root of ancestors(prefix)) {
      const street = streets.get(root);
      if (street ? street.land : packages.has(root)) return root;
    }
    return '';
  }

  // An avenue holds as many terraces as lie between two creeks. A folder that
  // fills two of them starts on a new one, so a huge package branches by folder.
  function openAvenues(root: string, estate: readonly Estate[]) {
    const subtree = new Map<string, number>();
    for (const { prefix, rows } of estate)
      for (const folder of ancestors(prefix)) subtree.set(folder, (subtree.get(folder) ?? 0) + rows);
    let row = 0;
    for (const street of estate) {
      const past = row % bandRows;
      if (past && street.prefix !== root && subtree.get(street.prefix)! >= 2 * bandRows) street.gap = bandRows - past;
      row += (street.gap ?? 0) + street.rows;
    }
  }

  /**
   * A large neighbourhood sits on a hill of its own. Its share of the checkout
   * decides, never its depth. A folder too large for one hill leaves that to the
   * folders inside it, and small folders stand on the ground they share.
   * The ground is shaped once, when it is first built on. Nothing raises or
   * lowers it later, however the folder grows, so every door keeps its height.
   * A folder that grew large rises where its next streets are built.
   */
  function raise(grounds: readonly Ground[], before: number) {
    const cells = next / bandRows, smallest = Math.max(2, Math.ceil(cells / 100)), largest = Math.max(6, Math.ceil(cells / 6));
    // How many rows each folder of a package holds by now, there and on its earlier land.
    const sizes = new Map(grounds.map(({ root }) => [root, new Map<string, number>()])), own = new Map<string, number>();
    for (const [prefix, { runs = [] }] of streets) {
      const root = holder(prefix), rows = runs.reduce((sum, [from, to]) => sum + to - from, 0);
      if (!rows || !sizes.has(root)) continue;
      own.set(prefix, rows);
      for (const folder of ancestors(prefix)) if (folder.startsWith(root)) sizes.get(root)!.set(folder, (sizes.get(root)!.get(folder) ?? 0) + rows);
    }
    type Part = { readonly part: string; readonly rows: number; readonly from: number; to: number };
    const parts: Part[] = [];
    for (const { root, placed, end } of grounds) {
      let last: Part | undefined;
      for (const [prefix, from, to] of placed) {
        const blocks = (rows: number) => Math.ceil(rows / bandRows), folder = [...ancestors(prefix)]
          .find(folder => blocks(sizes.get(root)!.get(folder) ?? 0) >= smallest && blocks(sizes.get(root)!.get(folder)!) <= largest);
        // The street of a folder too large for one hill can still be a large part by itself.
        const rows = folder === undefined ? own.get(prefix)! : sizes.get(root)!.get(folder)!, part = folder ?? prefix + '*';
        if (last?.part === part) last.to = to;
        else if (blocks(rows) >= smallest) parts.push(last = { part, rows, from, to });
        else last = undefined;
      }
      // What an annex has to spare is there for the part that ends it.
      if (last && end) last.to = Math.ceil(end / bandRows) * bandRows;
    }
    // Land given up or skipped earlier already has its shape.
    let free = Math.ceil(before / bandRows);
    for (const { rows, from, to } of parts.sort((a, b) => a.from - b.from)) {
      // A block at either end belongs to whichever neighbour fills most of it.
      const first = Math.max(free, Math.round(from / bandRows)), end = Math.round(to / bandRows);
      if (first >= end || hills.length >= hillLimit) continue;
      const share = Math.max(1, rows / bandRows / smallest);
      hills.push([first, end, Math.min(hillTop, hillTop / 2 + Math.round(hillTop * Math.log(share) / Math.log(largest / smallest)) / 2)]);
      free = end;
    }
  }

  function settle(owners: readonly Owner[]) {
    const estates = new Map<string, Estate[]>(), totals = new Map(owners.map(({ prefix, total }) => [prefix, total]));
    const bare: string[] = [];
    for (const { prefix, files } of owners) {
      const names = inWalkingOrder([...files].filter(name => !parcels.has(name)));
      const street = streets.get(prefix);
      if (street?.free && names.length) {
        const free = street.free.sort((a, b) => a % squareUnit - b % squareUnit);
        for (const name of names.splice(0, free.length)) parcels.set(name, free.shift()!);
        if (!free.length) delete street.free;
      }
      if (!names.length) {
        if (!street) bare.push(prefix);
        continue;
      }
      const root = holder(prefix);
      const estate = estates.get(root) ?? [];
      // The first street of a new package holds its square, whichever folder lives there.
      let square: PackageSquare | undefined;
      if (!estate.length && !streets.get(root)?.land) {
        const files = totals.get(root)!;
        // The first door faces the square from across the street.
        square = { lots: files >= 120 ? 3 : files >= 12 ? 2 : 1, side: 1 - (hash(names[0]!) & 1) };
      }
      const open = street?.limit !== undefined;
      const taken: Sides = open ? street!.end! : [0, 0];
      if (square) taken[square.side] = square.lots;
      const plan = frontages(names, taken);
      const spare = open ? street!.limit! - street!.row! - 1 : -1;
      const extra = Math.max(0, plan.row - spare);
      estate.push({ prefix, street, square, plan, spare, rows: extra && roomFor(extra, plan.end) });
      estates.set(root, estate);
    }
    // A folder of folders has no street. It is remembered for its package's land and its entrance.
    for (const prefix of bare) streets.set(prefix, {});
    // Shallow packages settle nearest the coast, however large their siblings are.
    const depth = (root: string) => root.split('/').length, before = next, grounds: Ground[] = [];
    for (const [root, estate] of inWalkingOrder([...estates], ([root]) => root).sort(([a], [b]) => depth(a) - depth(b))) {
      let land = streets.get(root)?.land, ground: Ground | undefined;
      if (!land) openAvenues(root, estate);
      const sum = () => estate.reduce((sum, { rows, gap = 0, from }) => from === undefined ? sum + gap + rows : sum, 0);
      if (land && freed.length && land[1] - land[0] < sum())
        for (const item of estate) if (item.rows) item.from = reclaim(item.rows, item.street?.row ?? land[0]);
      const need = sum();
      if (!land || land[1] - land[0] < need) {
        // An annex leaves room in step with the folders that outgrew their streets, so a project that keeps growing gets whole blocks.
        const held = land ? estate.reduce((sum, { street, rows }) => rows ? (street?.runs ?? []).reduce((sum, [from, to]) => sum + to - from, sum) : sum, 0) : 0;
        const rows = need + Math.max(1 + (need >> 3), land ? Math.max(3, held >> 1) : 0);
        const row = reserve(rows);
        grounds.push(ground = { root, placed: [], ...(land && { end: row + rows }) });
        land = [row, row + rows];
      }
      let [row] = land;
      for (const { prefix, street, square, plan, spare, rows, gap = 0, from: reclaimed } of estate) {
        const from = reclaimed ?? row + gap;
        const at = (step: number) => step <= spare ? street!.row! + step : from + step - spare - 1;
        const code = square && squareCode(square.lots, square.side);
        const head = square ? { row: at(0), code: code! } : street?.square;
        for (const { name, row: step, door } of plan.lots) {
          const row = at(step);
          parcels.set(name, row * streetDoors + door + (head?.row === row ? head.code * squareUnit : 0));
        }
        streets.set(prefix, { ...street, row: at(plan.row), end: plan.end,
          limit: rows ? from + rows : street!.limit!, ...(head && { square: head }),
          gate: street?.gate ?? at(0), ...(street?.gate !== undefined && street.row === undefined && { post: at(0) }), runs: rows ? joined([...street?.runs ?? [], [reclaimed ?? row, from + rows]]) : street!.runs! });
        if (reclaimed !== undefined) continue;
        if (rows) ground?.placed.push([prefix, from, from + rows]);
        row = from + rows;
      }
      streets.get(root)!.land = [row, land[1]];
    }
    if (grounds.length) raise(grounds, before);
    // Children come before their folder. A folder of folders is entered at the first gate inside it.
    const nearest = new Map<string, number>();
    for (const { prefix } of [...owners].reverse()) {
      const street = streets.get(prefix)!, owner = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
      street.gate ??= nearest.get(prefix)!;
      if (prefix) nearest.set(owner, Math.min(street.gate, nearest.get(owner) ?? Infinity));
    }
  }

  // Reconstruct occupied lots before admitting newer streets. Retired paths
  // keep their lots but must never appear in the current survey.
  for (const batch of batches) settle(directories(batch));
  settle(live);
  if (batches.length) {
    const active = new Set<string>();
    for (const { prefix, files } of live) {
      active.add(prefix);
      for (const name of files) active.add(name);
    }
    for (const [present, departed] of [[streets, closed], [parcels, gone]] as [Map<string, Lane | number>, Map<string, Lane | number>][]) {
      const left = [...present].filter(([name]) => !active.has(name));
      for (const [name] of left) present.delete(name);
      // By lot, which is the same on every machine. A key can be salted. The order of streets decides nothing.
      if (present === parcels) left.sort((a, b) => (a[1] as number) % squareUnit - (b[1] as number) % squareUnit);
      for (const [name, held] of left) departed.set(key(name), held);
    }
    release();
  }
  return { parcels, streets, ...entrancesOf(live, streets), hills, next, gone, closed, freed, peak };
}

/**
 * Where each folder is entered. It keeps its first gate for good: the first row
 * its own files took, or the first gate inside a folder of folders, which the
 * two then share. The gate stays when that lane empties and when the folder
 * gains files of its own. Those stand elsewhere, so a post marks their street.
 */
function entrancesOf(live: readonly Owner[], streets: ReadonlyMap<string, DistrictStreet>) {
  const entrances = new Map<string, Entrance>(), at = new Map<number, Entrance>(), posts = new Map<string, number>();
  // Folders that share a gate lie inside one another. It carries the innermost name.
  for (const { prefix } of live) at.set(streets.get(prefix)!.gate!, { path: prefix.slice(0, -1), row: streets.get(prefix)!.gate! });
  for (const { prefix, files } of live) {
    const { gate, post } = streets.get(prefix)!, path = prefix.slice(0, -1);
    entrances.set(path, at.get(gate!)!);
    if (post !== undefined && files.size && at.get(gate!)!.path !== path) posts.set(path, post);
  }
  return { entrances, posts };
}

/** A folder's entries in the order their doors stand, own files first, so a page is a stretch of street. */
export function inStreetOrder<Entry extends { readonly path: string; readonly folder: boolean }>({ parcels, entrances }: DistrictSurvey, entries: Entry[]) {
  const at = ({ path, folder }: Entry) => folder ? entrances.get(path)!.row : parcels.get(path)! % squareUnit;
  return entries.sort((a, b) => Number(a.folder) - Number(b.folder) || at(a) - at(b) || (a.path < b.path ? -1 : 1));
}

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
/** Subfolders a gate names, and entries beside a folder that its links can lead to. */
const wayLimit = 12, besideLimit = 11;

/**
 * What stands at the entrance of a directory's own street. Folders that begin
 * on the same street are named together, outermost first. The checkout itself
 * has a street but no gate, so nothing begins there. The streets before and
 * after it let a walker's surroundings load in the order they stand.
 */
export function neighbourhood({ parcels, streets, entrances, posts }: DistrictSurvey, directory: string): Neighbourhood | undefined {
  const post = posts.has(directory), entrance: Entrance | undefined = post ? { path: directory, row: posts.get(directory)! } : entrances.get(directory);
  if (entrance?.path !== directory) return;
  const begins = post && directory ? [directory] : [], shared = [directory];
  if (!post) for (let path = directory; path; path = folderOf(path)) {
    if (entrances.get(path) !== entrance) break;
    begins.unshift(path);
    if (entrances.get(folderOf(path)) === entrance) shared.push(folderOf(path));
  }
  const ways: Neighbourhood['ways'][number][] = [], beside: Neighbourhood['beside'][number][] = [], chain = new Set(begins), parents = new Set(shared);
  let previous: Entrance | undefined, next: Entrance | undefined;
  for (const [path, other] of entrances)
    if (path && !chain.has(path) && parents.has(folderOf(path))) ways.push({ path, entrance: other });
  for (const other of [...entrances.values(), ...Array.from(posts, ([path, row]) => ({ path, row, post: true }))]) {
    if (other.row < entrance.row && (!previous || previous.row < other.row)) previous = other;
    if (other.row > entrance.row && (!next || next.row > other.row)) next = other;
  }
  ways.sort((a, b) => a.entrance.row - b.entrance.row);
  // A folder that is alone in its parent holds the same files, so look beside the parent.
  for (const path of [...begins].reverse()) {
    const owner = folderOf(path), prefix = owner && owner + '/';
    for (const other of entrances.keys()) if (other && other !== path && folderOf(other) === owner) beside.push({ path: other, folder: true });
    for (const other of parcels.keys())
      if (other.startsWith(prefix) && other.indexOf('/', prefix.length) < 0) beside.push({ path: other, folder: false });
    if (beside.length) break;
  }
  let district = '';
  for (const root of ancestors(directory + '/')) if (streets.get(root)?.land) district = root.slice(0, -1);
  return { row: entrance.row, ...(post && { post }), begins, district, civic: !!streets.get(directory && directory + '/')!.square,
    ways: ways.slice(0, wayLimit), further: Math.max(0, ways.length - wayLimit), beside: beside.slice(0, besideLimit),
    ...(previous && { previous }), ...(next && { next }) };
}
