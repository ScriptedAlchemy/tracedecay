// Shared by the Git reader and the authorized standalone directory. Only the
// parcel number travels with a visible entry. A street page is never a unit
// of land. The planner needs neither source text nor a dependency graph.
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function hash(path) {
  let seed = 2166136261;
  for (let i = 0; i < path.length; i++) seed = Math.imul(seed ^ path.charCodeAt(i), 16777619);
  return seed >>> 0;
}

export function districtPlan(paths) {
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
  const parcels = new Map();
  let row = 0;
  // Build from the coast uphill. Reserve a terrace per directory, then as
  // many courtyards as its direct children require. Neighbouring packages
  // at the same depth remain together. The API can sort the pages differently.
  for (const { prefix, children } of [...owners.values()].sort((a, b) =>
    a.depth - b.depth || order(a.prefix, b.prefix))) {
    const seed = hash(prefix);
    const names = [...children.keys()].sort((a, b) =>
      Number(owners.has(b + '/')) - Number(owners.has(a + '/')) || order(a, b));
    let end = [0, 0];
    let court = 0;
    for (const name of names) {
      const files = children.get(name);
      // Larger estates get a green beside the building. Vary frontage and
      // street length without changing a gate on change/selection updates.
      const width = files >= 100 ? 3 : files >= 6 ? 2 : 1;
      const capacity = 4 + ((seed + court) % 3);
      if (Math.min(...end) + width > capacity) {
        row++;
        court++;
        end = [0, 0];
      }
      let side = hash(name) & 1;
      if (end[side] > end[1 - side] + 1 || end[side] + width > 4 + ((seed + court) % 3)) side = 1 - side;
      const column = end[side] + Math.floor(width / 2);
      parcels.set(name, row * 12 + column * 2 + side);
      end[side] += width;
    }
    row++;
  }
  return parcels;
}
