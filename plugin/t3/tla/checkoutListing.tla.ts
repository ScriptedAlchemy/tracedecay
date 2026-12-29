// The folder-only rule `build/` can hide a directory where an untracked file
// once stood. The outside exclude rule can hide `local.ts` while it exists.
// Each ask answers from Git or a kept listing, then a separate action may
// retain Git's answer. Removing a rule leaves no change time to observe.
type Entry = 'file' | 'link' | 'folder' | 'missing';
type Stamp = { folder: number; exclude: boolean };
type Names = { build: boolean; local: boolean };
type Listing = { names: Names; stamp: Stamp };

let entry: Entry = 'file';
let folder = 0;
let exclude = true;
let pending: Listing | null = null;
let kept: Listing | null = null;
let answer: Names | null = null;

const fileOrLink = () => entry === 'file' || entry === 'link';
const git = (): Names => ({ build: fileOrLink(), local: !exclude });
const stamp = (): Stamp => ({ folder, exclude });

export const replaceEntry = (next: Entry) => {
  if (next === entry || folder >= 3) return;
  entry = next;
  folder++;
  answer = null;
};

export const deleteExclude = () => {
  if (!exclude) return;
  exclude = false;
  answer = null;
};

export const ask = () => {
  if (pending) return;
  if (kept && kept.stamp.exclude === exclude) {
    if (kept.stamp.folder !== folder) {
      const present = fileOrLink();
      const missing = kept.names.build && !present;
      const unlisted = !kept.names.build && fileOrLink();
      kept = { names: missing || unlisted ? git() : kept.names, stamp: stamp() };
    }
    answer = kept.names;
    return;
  }
  kept = null;
  answer = git();
  pending = { names: answer, stamp: stamp() };
};

export const retain = () => {
  if (!pending) return;
  if (pending.stamp.folder === folder && pending.stamp.exclude === exclude) {
    kept = { names: pending.names, stamp: stamp() };
  }
  pending = null;
};

export const aListedPathStillNamesAFileOrLink = () => !answer || answer.build === git().build;
export const theOutsideRuleMatchesTheAnswer = () => !answer || answer.local === git().local;
