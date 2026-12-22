export type DiffLine = { readonly kind: ' ' | '+' | '-'; readonly old?: number; readonly new?: number; readonly text: string };

// Myers keeps one frontier per edit. Past this many edits the two sides share
// too little to align, and a whole replacement is still exact.
const maxEdits = 1500;

function edits(a: readonly string[], b: readonly string[]) {
  const limit = Math.min(maxEdits, a.length + b.length);
  const frontier = new Int32Array(2 * limit + 3);
  const middle = limit + 1;
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    trace.push(frontier.slice(middle - d - 1, middle + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && frontier[middle + k - 1]! < frontier[middle + k + 1]!);
      let x = down ? frontier[middle + k + 1]! : frontier[middle + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      frontier[middle + k] = x;
      if (x >= a.length && x - k >= b.length) return trace;
    }
  }
  return undefined;
}

/** The changed lines of `b` against `a`, oldest side first within each replacement. Line numbers start at one. */
export function diffLines(a: readonly string[], b: readonly string[]): DiffLine[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const left = a.slice(head, a.length - tail), right = b.slice(head, b.length - tail);
  const middle: DiffLine[] = [];
  const removed = (x: number) => ({ kind: '-', old: head + x + 1, text: left[x]! } as const);
  const added = (y: number) => ({ kind: '+', new: head + y + 1, text: right[y]! } as const);
  const trace = left.length && right.length ? edits(left, right) : undefined;
  if (trace) {
    let x = left.length, y = right.length;
    for (let d = trace.length - 1; d >= 0; d--) {
      const saved = trace[d]!;
      const at = (k: number) => saved[k + d + 1]!;
      const k = x - y;
      const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
      const from = d === 0 ? 0 : down ? at(k + 1) : at(k - 1);
      const start = d === 0 ? 0 : down ? from - k - 1 : from - k + 1;
      while (x > from && y > start && x > 0 && y > 0 && left[x - 1] === right[y - 1]) {
        x--; y--;
        middle.push({ kind: ' ', old: head + x + 1, new: head + y + 1, text: right[y]! });
      }
      if (d === 0) break;
      if (down) middle.push(added(--y));
      else middle.push(removed(--x));
    }
    middle.reverse();
  } else {
    for (let x = 0; x < left.length; x++) middle.push(removed(x));
    for (let y = 0; y < right.length; y++) middle.push(added(y));
  }
  // Read each replacement as what left, then what arrived.
  const ordered: DiffLine[] = [];
  let arrived: DiffLine[] = [];
  for (const line of middle) {
    if (line.kind === '+') arrived.push(line);
    else {
      if (line.kind === ' ') { ordered.push(...arrived); arrived = []; }
      ordered.push(line);
    }
  }
  ordered.push(...arrived);
  const same = (index: number, offset: number): DiffLine =>
    ({ kind: ' ', old: index + 1, new: index + offset + 1, text: a[index]! });
  return [
    ...Array.from({ length: head }, (_, i) => same(i, 0)), ...ordered,
    ...Array.from({ length: tail }, (_, i) => same(a.length - tail + i, b.length - a.length)),
  ];
}

export const contextLines = 3;

/** Keep changed lines and their nearest context. Each run of kept lines is one hunk. */
export function hunksOf(lines: readonly DiffLine[]) {
  const rows: (DiffLine & { readonly hunk: number })[] = [];
  const changes = lines.flatMap(({ kind }, i) => kind === ' ' ? [] : [i]);
  let hunk = -1, end = 0;
  for (const at of changes) {
    const start = Math.max(end, at - contextLines);
    if (hunk < 0 || start > end) hunk++;
    end = Math.min(lines.length, at + contextLines + 1);
    for (let i = start; i < end; i++) rows.push({ ...lines[i]!, hunk });
  }
  return { rows, hunks: hunk + 1 };
}
