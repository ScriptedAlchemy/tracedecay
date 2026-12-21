// Shared by the Git reader and the authorized standalone directory. Only the
// parcel number travels with a visible entry. A street page is never a unit
// of land. The planner needs neither source text nor a dependency graph.
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function hash(path) {
  let seed = 2166136261;
  for (let i = 0; i < path.length; i++) seed = Math.imul(seed ^ path.charCodeAt(i), 16777619);
  return seed >>> 0;
}

function directories(paths) {
  const owners = new Map();
  for (const path of paths) {
    let prefix = '', depth = 0;
    for (;;) {
      const sep = path.indexOf('/', prefix.length);
      const child = sep < 0 ? path : path.slice(0, sep);
      let owner = owners.get(prefix);
      if (!owner) {
        owner = { prefix, depth, children: new Map() };
        owners.set(prefix, owner);
      }
      owner.children.set(child, (owner.children.get(child) ?? 0) + 1);
      if (sep < 0) break;
      depth++;
      prefix = child + '/';
    }
  }
  return [...owners.values()].sort((a, b) => a.depth - b.depth || order(a.prefix, b.prefix));
}

const doors = 12;

export function districtPlan(paths) {
  return districtSurvey(paths).parcels;
}

export function districtSurvey(paths, { previous, history = [] } = {}) {
  const parcels = new Map();
  const streets = new Map();
  let next = previous?.next ?? 0;
  const live = directories(paths);
  if (previous) {
    for (const { prefix, children } of live) {
      const street = previous.streets.get(prefix);
      if (street) streets.set(prefix, { row: street.row, end: [...street.end] });
      for (const name of children.keys()) {
        const parcel = previous.parcels.get(name);
        if (parcel !== undefined) parcels.set(name, parcel);
      }
    }
  }

  function settle(owners) {
    const folders = new Set(owners.map(owner => owner.prefix));
    for (const { prefix, children } of owners) {
      const names = [...children.keys()].filter(name => !parcels.has(name)).sort((a, b) =>
        Number(folders.has(b + '/')) - Number(folders.has(a + '/')) || order(a, b));
      let street = streets.get(prefix);
      for (const name of names) {
        const files = children.get(name);
        const width = files >= 100 ? 3 : files >= 6 ? 2 : 1;
        if (!street || Math.min(...street.end) + width > doors / 2) {
          street = { row: next++, end: [0, 0] };
          streets.set(prefix, street);
        }
        const { row, end } = street;
        let side = hash(name) & 1;
        if (end[side] > end[1 - side] + 1 || end[side] + width > doors / 2) side = 1 - side;
        const column = end[side] + Math.floor(width / 2);
        parcels.set(name, row * doors + column * 2 + side);
        end[side] += width;
      }
    }
  }

  // Reconstruct occupied lots before admitting newer streets. Retired paths
  // can reserve space but must never appear in the current survey.
  for (const batch of history) settle(directories(batch));
  settle(live);
  if (history.length) {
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
