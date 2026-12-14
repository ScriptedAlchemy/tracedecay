import { createHash } from 'node:crypto';
import { relative, resolve, sep } from 'node:path';
import * as Schema from 'effect/Schema';
import { codePath } from '../core/path.ts';
import { lineageMaxHunks, lineageMaxLines } from './definition.ts';

const isCodePath = Schema.is(codePath);
const noNewline = '\\ No newline at end of file';
const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?\r?$/;
const maxLine = 0xffff_ffff;
export type Range = { startLine: number; endLine: number };
export type Postimage = { startLine: number; lineCount: number; digest: string };
export type ChangedLine = { line: number; startColumn: number; endColumn: number; inserted: boolean };
export type PatchHunk = { before: Range[]; after: Range[]; changedLines: ChangedLine[]; postimage: Postimage | null };

export function localPath(root: string, value: string, cwd = root) {
  if (/[\p{Cc}\p{Cf}\\]/u.test(value) || value.split(sep).includes('..')) return null;
  const path = relative(root, resolve(cwd, value)).split(sep).join('/');
  return isCodePath(path) ? path : null;
}

function addLine(ranges: Range[], line: number) {
  const last = ranges.at(-1);
  if (last?.endLine === line - 1) last.endLine = line;
  else ranges.push({ startLine: line, endLine: line });
}

function changedColumns(before: string, after: string, line: number, inserted: boolean): ChangedLine | undefined {
  // Columns are UTF-16 offsets into source content, without its line terminator.
  before = before.replace(/\r?\n$/, '');
  after = after.replace(/\r?\n$/, '');
  let startColumn = 0;
  let endColumn = after.length;
  while (startColumn < before.length && startColumn < endColumn && before[startColumn] === after[startColumn])
    startColumn++;
  let beforeEnd = before.length;
  while (startColumn < beforeEnd && startColumn < endColumn && before[beforeEnd - 1] === after[endColumn - 1]) {
    beforeEnd--;
    endColumn--;
  }
  if (startColumn === endColumn) return;
  return { line, startColumn, endColumn, inserted };
}

function coordinates(startText: string | undefined, countText: string | undefined) {
  const start = Number(startText);
  const count = countText === undefined ? 1 : Number(countText);
  if (!Number.isSafeInteger(start) || start < 0 || start + count > maxLine ||
      count > lineageMaxLines || (start === 0 && count > 0)) return null;
  return { start, count };
}

function readHunk(lines: readonly string[], index: number, header: RegExpExecArray) {
  const old = coordinates(header[1], header[2]);
  const next = coordinates(header[3], header[4]);
  if (!old || !next) return null;
  const before: Range[] = [];
  const after: Range[] = [];
  const post: string[] = [];
  const changedLines: ChangedLine[] = [];
  const removed: string[] = [];
  const added: { line: number; value: string }[] = [];
  const endChange = () => {
    for (const [index, { line, value }] of added.entries()) {
      // A one-to-one edit gives byte-exact prefix/suffix anchors. A pure insertion
      // has no preimage. Other replacements have no unique per-line mapping.
      const previous = removed.length === 0 ? '' :
        removed.length === 1 && added.length === 1 ? removed[index] : undefined;
      if (previous === undefined) continue;
      const columns = changedColumns(previous, value, line, removed.length === 0);
      if (columns) changedLines.push(columns);
    }
    removed.length = 0;
    added.length = 0;
  };
  const pre: string[] = [];
  let oldRead = 0;
  let newRead = 0;
  let oldEnded = false;
  let newEnded = false;
  while (oldRead < old.count || newRead < next.count) {
    const row = lines[index++];
    const marker = row?.charAt(0);
    if (!row || index >= lines.length || (marker !== ' ' && marker !== '+' && marker !== '-')) return null;
    const unterminated = lines[index]?.replace(/\r$/, '') === noNewline;
    if (unterminated) index++;
    // A carriage return on a diff body line is source data. Strip only the diff LF.
    const value = row.slice(1) + (unterminated ? '' : '\n');
    if (marker === ' ') endChange();
    if (marker !== '+') {
      if (oldEnded || oldRead >= old.count) return null;
      if (marker === '-') {
        addLine(before, old.start + oldRead);
        removed.push(value);
      }
      pre.push(value);
      oldRead++;
      oldEnded = unterminated;
    }
    if (marker !== '-') {
      if (newEnded || newRead >= next.count) return null;
      if (marker === '+') {
        addLine(after, next.start + newRead);
        added.push({ line: next.start + newRead, value });
      }
      post.push(value);
      newRead++;
      newEnded = unterminated;
    }
  }
  endChange();
  const content = post.join('');
  const preimage = pre.join('');
  if (preimage === content || /[\x00\p{Cs}]/u.test(preimage + content)) return null;
  const hunk: PatchHunk = { before, after, changedLines, postimage: next.count && after.length ? {
    startLine: next.start, lineCount: next.count, digest: createHash('sha256').update(content).digest('hex'),
  } : null };
  return { hunk, index, old, next, oldEnded, newEnded };
}

function headerPath(line: string, prefix: string, root: string, git: boolean, cwd: string) {
  let token = line.slice(4).split('\t', 1)[0]?.replace(/\r$/, '') ?? '';
  if (token.startsWith('"') && token.endsWith('"')) token = token.slice(1, -1);
  if (token === '/dev/null') return null;
  // Quoted escape sequences and unsupported paths fail closed at localPath.
  if (git && token.startsWith(prefix)) token = token.slice(2);
  return localPath(root, token, cwd);
}

/** Unified diff hunk counts delimit the body, including source lines resembling file headers. */
export function patchHunks(patch: string | undefined, root: string, oldPath: string | null,
  newPath: string | null, allowHeaderless: boolean, cwd = root): PatchHunk[] | null {
  if (!patch?.endsWith('\n')) return null;
  // Actual Git file boundaries start with an unprefixed marker outside the hunk body.
  const sections = patch.split(/(?=^diff --git )/m);
  let selected: PatchHunk[] | undefined;
  for (const section of sections) {
    const lines = section.split('\n');
    const git = section.startsWith('diff --git ');
    let index = git ? 1 : 0;
    while (git && /^(index |(?:old|new|deleted file|new file) mode |(?:similarity|dissimilarity) index |(?:rename|copy) (?:from|to) )/.test(lines[index] ?? '')) index++;
    const old = lines[index];
    const next = lines[index + 1];
    if (old?.startsWith('--- ') && next?.startsWith('+++ ')) {
      const before = headerPath(old, 'a/', root, git, cwd);
      const after = headerPath(next, 'b/', root, git, cwd);
      const sideMatches = (value: string, path: string | null, expected: string | null) =>
        expected === null ? /^\/dev\/null\r?$/.test(value.slice(4)) : path === expected;
      if (!sideMatches(old, before, oldPath) || !sideMatches(next, after, newPath)) continue;
      index += 2;
    } else if (git || sections.length !== 1 || !allowHeaderless) continue;
    if (selected) return null;
    selected = [];
    let previousOldEnd = 0;
    let previousNewEnd = 0;
    let previousUnterminated = false;
    while (index < lines.length - 1) {
      const header = hunkHeader.exec(lines[index++] ?? '');
      if (!header || selected.length === lineageMaxHunks || previousUnterminated) return null;
      const read = readHunk(lines, index, header);
      if (!read || read.old.start < previousOldEnd || read.next.start < previousNewEnd ||
          (oldPath === null && read.old.count !== 0) || (newPath === null && read.next.count !== 0)) return null;
      selected.push(read.hunk);
      previousOldEnd = read.old.start + read.old.count;
      previousNewEnd = read.next.start + read.next.count;
      previousUnterminated = read.oldEnded || read.newEnded;
      index = read.index;
    }
  }
  return selected?.length ? selected : null;
}
