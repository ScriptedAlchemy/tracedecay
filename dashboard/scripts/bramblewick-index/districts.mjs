// Shared by the Git reader and the authorized standalone directory. Only the
// parcel number travels with a visible entry. A street page is never a unit
// of land. The planner needs neither source text nor a dependency graph.
//
// Every package holds one run of rows. Its folders take consecutive rows in
// depth-first order, so each folder and everything inside it is contiguous.
// A retained survey never moves a door. New files use the spare frontage of
// their folder, then the spare rows of their package, then an annex past the
// last row. Only a fresh survey, with no retained one to extend, replans.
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

function frontages(names, children, taken) {
  const lots = [];
  let row = 0, end = [...taken];
  for (const name of names) {
    const files = children.get(name);
    const width = files >= 100 ? 3 : files >= 6 ? 2 : 1;
    if (Math.min(...end) + width > frontage) {
      row++;
      end = [0, 0];
    }
    let side = hash(name) & 1;
    if (end[side] > end[1 - side] + 1 || end[side] + width > frontage) side = 1 - side;
    lots.push({ name, row, door: (end[side] + Math.floor(width / 2)) * 2 + side });
    end[side] += width;
  }
  return { lots, row, end };
}

// Leave a quarter of the frontage vacant for the folder's next files.
const roomFor = (rows, end) =>
  Math.max(rows, Math.ceil(((rows - 1) * streetDoors + end[0] + end[1]) * 1.25 / streetDoors));

export function districtPlan(paths) {
  return districtSurvey(paths).parcels;
}

export function districtSurvey(paths, { previous, history = [] } = {}) {
  const parcels = new Map();
  const streets = new Map();
  const vacant = [];
  let next = previous?.next ?? 0;
  const census = [...paths];
  const batches = history.map(batch => [...batch]);
  const packages = packageRoots([...batches, census].flat());
  const live = directories(census);
  if (previous) {
    for (const { prefix, children } of live) {
      const street = previous.streets.get(prefix);
      if (street) streets.set(prefix, { ...street, end: [...street.end], ...(street.land && { land: [...street.land] }) });
      for (const name of children.keys()) {
        const parcel = previous.parcels.get(name);
        if (parcel !== undefined) parcels.set(name, parcel);
      }
    }
  }

  // Keep a package between two creeks when it fits. Smaller packages later in
  // the same survey can use the rows this skips.
  function reserve(rows) {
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
      if (!names.length) continue;
      let street = streets.get(prefix), square;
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
      const need = estate.reduce((sum, { rows, gap = 0 }) => sum + gap + rows, 0);
      let land = streets.get(root)?.land;
      if (!land || land[1] - land[0] < need) {
        const rows = need + Math.max(1 + (need >> 3), land ? 3 : 0);
        const row = reserve(rows);
        land = [row, row + rows];
      }
      let [row] = land;
      for (const { prefix, street, square, plan, spare, rows, gap = 0 } of estate) {
        row += gap;
        const from = row;
        const at = step => step <= spare ? street.row + step : from + step - spare - 1;
        const code = square && squareCode(square.lots, square.side);
        const head = square ? { row: at(0), code } : street?.square;
        for (const { name, row: step, door } of plan.lots) {
          const row = at(step);
          parcels.set(name, row * streetDoors + door + (head?.row === row ? head.code * squareUnit : 0));
        }
        streets.set(prefix, { ...street, row: at(plan.row), end: plan.end,
          limit: rows ? from + rows : street.limit, ...(head && { square: head }) });
        row += rows;
      }
      streets.get(root).land = [row, land[1]];
    }
  }

  // Reconstruct occupied lots before admitting newer streets. Retired paths
  // can reserve space but must never appear in the current survey.
  for (const batch of batches) settle(directories(batch));
  settle(live);
  if (batches.length) {
    const active = new Set();
    for (const { prefix, children } of live) {
      active.add(prefix);
      for (const name of children.keys()) active.add(name);
    }
    for (const prefix of streets.keys()) if (!active.has(prefix)) streets.delete(prefix);
    for (const name of parcels.keys()) if (!active.has(name)) parcels.delete(name);
  }
  return { parcels, streets, next };
}
