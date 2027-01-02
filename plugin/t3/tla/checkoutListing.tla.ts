// checkoutListing.ts: listingRules, Git, and keep run at different times.
// Start without info/exclude so it can appear only for Git's read. Replacing
// a file with an ignored build/ directory changes the checkout folder stamp.
// Bound both directories to two mutations. Stamps stand for settled observations.
// `afterLook`, `mayKeep` and `listable` are the checks of checkoutListing.ts.
import { afterLook, listable, mayKeep } from '../src/core/listingEvidence.ts';

type Entry = 'file' | 'link' | 'folder' | 'missing';
type Stamp = { folder: number; rules: number[] };
type Names = { build: boolean; local: boolean };
type Listing = { names: Names; stamp: Stamp };

let entry: Entry = 'file';
let folder = 0;
let exclude = false;
let info = 0;
let stable = false;
let before: Stamp | null = null;
let pending: Names | null = null;
let kept: Listing | null = null;
let answer: Names | null = null;

const fileOrLink = () => entry === 'file' || entry === 'link';
const git = (): Names => ({ build: fileOrLink(), local: !exclude });
const rules = () => [exclude ? 1 : 0, info];
const stamp = (): Stamp => ({ folder, rules: rules() });
// What a directory entry looks like to readdir.
const dirent = () => ({
  isFile: () => entry === 'file', isSymbolicLink: () => entry === 'link', isDirectory: () => entry === 'folder',
});

export const replaceEntry = (next: Entry) => {
  if (next === entry || folder >= 2) return;
  entry = next;
  folder++;
  answer = null;
  stable = false;
};

export const changeExclude = () => {
  if (info >= 2) return;
  exclude = !exclude;
  info++;
  answer = null;
  stable = false;
};

export const ask = () => {
  if (before) return;
  const next = kept ? afterLook({ rules: kept.stamp.rules, stamps: [kept.stamp.folder] }, { rules: rules(), folders: [folder] })
    : 'list-again';
  if (kept && next !== 'list-again') {
    if (next === 'mend') {
      const present = listable(dirent());
      const missing = kept.names.build && !present;
      const unlisted = !kept.names.build && present;
      kept = { names: missing || unlisted ? git() : kept.names, stamp: stamp() };
    }
    answer = kept.names;
    return;
  }
  kept = null;
  before = stamp();
  stable = true;
};

export const readGit = () => {
  if (!before || pending) return;
  pending = git();
  answer = pending;
};

export const retain = () => {
  if (!before || !pending) return;
  if (mayKeep(before.rules, rules(), before.folder !== folder)) {
    kept = { names: pending, stamp: stamp() };
  }
  before = null;
  pending = null;
};

// A read may age while Git returns. A retained answer must still match a fresh
// read whenever its stamps authorize reuse, even if nobody asks again yet.
export const aListedPathStillNamesAFileOrLink = () => !answer || answer.build === git().build;
export const theOutsideRuleMatchesTheAnswer = () => !answer || answer.local === git().local;
export const noTransientRuleInCache = () => !kept || kept.stamp.rules[1] !== info || kept.names.local === !exclude;
export const stableReadsAreReusable = () => !stable || before !== null || kept !== null;
