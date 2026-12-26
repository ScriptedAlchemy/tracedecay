import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

// One line per visited file, written as soon as the visit ends. A stopped tour
// loses at most the file it was at, and machines share work without talking.
export const format = 'bramblewick.tour/1';
const same = ['format', 'project', 'revision', 'files', 'release'];

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Neighbours in a directory stand near one another, so a machine takes them together. */
export function portion(paths, { index = 0, count = 1, stretch = 48 } = {}) {
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(index) || index < 0 || index >= count)
    throw new Error('A shard is I/N, with I from 1 to N.');
  const ordered = [...paths].sort((a, b) => {
    const [p, q] = [dirname(a), dirname(b)];
    return p < q ? -1 : p > q ? 1 : a < b ? -1 : Number(a > b);
  });
  const stretches = [];
  for (let at = 0; at < ordered.length; at += stretch) stretches.push(ordered.slice(at, at + stretch));
  // Take stretches from all over the repository in turn, so a tour that stops early has still seen every part.
  const turn = i => i * .6180339887498949 % 1;
  return stretches.map((stretch, i) => ({ stretch, i })).filter(({ i }) => i % count === index)
    .sort((a, b) => turn(a.i) - turn(b.i)).map(({ stretch }) => stretch);
}

export function parse(text, name = 'record') {
  const lines = text.split('\n');
  // Only the last line can be cut short, by a stop during its write.
  const tail = lines.pop();
  const [header, ...rows] = lines.map(line => JSON.parse(line));
  if (header?.format !== format) throw new Error(name + ' is not a tour record.');
  return { header, rows, cut: tail.length };
}

function agree(a, b, name) {
  for (const key of same) if (a[key] !== b[key])
    throw new Error(`${name} toured another world: ${key} is ${b[key]}, not ${a[key]}.`);
}

/** Continue a record of the same world, or start one. */
export async function openRecord(file, header) {
  header = { format, ...header };
  await mkdir(dirname(file), { recursive: true });
  const text = await readFile(file, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  let rows = [];
  if (text) {
    const found = parse(text, file);
    agree(header, found.header, file);
    rows = found.rows;
    if (found.cut) await writeFile(file, text.slice(0, text.lastIndexOf('\n') + 1));
  } else await writeFile(file, JSON.stringify(header) + '\n');
  let last = Promise.resolve();
  return { rows, append: row => last = last.then(() => appendFile(file, JSON.stringify(row) + '\n')), settled: () => last };
}

/**
 * The files still to visit, shared by the players. A player takes a file before
 * walking to it. A file whose visit breaks goes back once, then counts as unreachable.
 */
export function rounds(stretches, visited) {
  const waiting = new Set(stretches.flat()), broken = new Set();
  for (const path of visited) waiting.delete(path);
  const queue = [...stretches];
  return {
    has: path => waiting.has(path),
    get left() { return waiting.size; },
    take: path => waiting.delete(path),
    /** The next file to search for. The rest of its stretch stays open to whoever walks past. */
    next() {
      while (queue.length) {
        const path = queue[0].find(path => waiting.has(path));
        if (path) {
          queue.push(queue.shift());
          return path;
        }
        queue.shift();
      }
    },
    /** Whether to try a broken visit again. */
    again(path) {
      if (broken.has(path)) return false;
      broken.add(path);
      waiting.add(path);
      queue.push([path]);
      return true;
    },
  };
}

const tally = values => {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
};
export function spread(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const at = q => sorted.length ? +sorted[Math.floor(q * (sorted.length - 1))].toFixed(2) : null;
  return { count: sorted.length, min: at(0), p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
}

/** Join the records of one world. A file that any machine reached counts as reached. */
export function merge(records, paths) {
  const [first, ...rest] = records;
  if (!first) throw new Error('No records to join.');
  for (const record of rest) agree(first.header, record.header, 'A record');
  const files = new Map(), moved = [];
  for (const { rows } of records) for (const row of rows) {
    const before = files.get(row.path);
    if (before?.place && row.place && digest(before.place) !== digest(row.place))
      moved.push({ path: row.path, places: [before.place, row.place] });
    // Keep the visit that says most: reached without a problem, reached, then not reached.
    const rank = visit => visit.unreachable ? 0 : visit.problems.length ? 1 : 2;
    if (!before || rank(row) > rank(before)) files.set(row.path, row);
  }
  const rows = [...files.values()], reached = rows.filter(row => !row.unreachable);
  const standing = new Map();
  for (const { path, place } of reached) if (place) {
    const key = place.join(',');
    standing.set(key, [...standing.get(key) ?? [], path]);
  }
  const problems = reached.flatMap(row => row.problems.map(problem => ({ path: row.path, problem })));
  const first5 = (list, key) => Object.fromEntries(Object.keys(tally(list.map(key))).map(kind =>
    [kind, list.filter(row => key(row) === kind).slice(0, 5).map(row => row.path)]));
  const unreachable = rows.filter(row => row.unreachable);
  return {
    ...first.header, tracked: paths?.length ?? null, visited: rows.length, reached: reached.length,
    reachedBy: tally(reached.map(row => row.how)),
    rooms: tally(reached.map(row => row.room?.state ?? 'not tried')),
    analysis: tally(reached.map(row => row.room?.summary?.split(' · ')[0] ?? 'none')), roomsRetried: reached.filter(row => row.room?.refusedOnce).length,
    roomExamples: first5(reached, row => row.room?.state ?? 'not tried'),
    unreachable: tally(unreachable.map(row => row.unreachable)), unreachableExamples: first5(unreachable, row => row.unreachable),
    unvisited: paths ? paths.filter(path => !files.has(path)).length : null,
    problems: tally(problems.map(row => row.problem)), problemExamples: first5(problems, row => row.problem),
    moved, sharedPlaces: [...standing.values()].filter(list => list.length > 1),
    travelMs: spread(reached.map(row => row.ms)), roomMs: spread(reached.map(row => row.room?.ms)),
  };
}
