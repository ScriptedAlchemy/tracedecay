// Test files keep `.test.tsx`, because the last suffix alone reads like the file they check.
const ending = /^(.+?)((?:\.(?:test|spec|stories|config|d))?\.[^./\s]{1,8})$/u;

/** A shortened name keeps its start and this ending. Names without an extension have none. */
export function nameParts(name: string): readonly [start: string, ending: string] {
  const parts = ending.exec(name);
  return parts ? [parts[1]!, parts[2]!] : [name, ''];
}
