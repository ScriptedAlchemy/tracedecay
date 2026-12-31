// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Run production folderSurvey() over every listing a plain project folder can give and every request checkout-map can
// make. T3 lists the folder's own files and where its repositories stand. `one` and `nested/two` are repositories;
// `one/stray.ts` is a file T3 should never list inside a repository, kept to check that it is never counted here.
// `docsx.md` sits beside `docs` and shares its first letters.
import { folderPageSize, folderSurvey, type FolderPage } from '../src/core/folderSurvey.ts';

type Directory = '' | 'docs' | 'one' | 'nested' | 'absent';
type Mode = 'census' | 'files' | 'branches' | 'search';
const files = [
  { path: 'notes.txt', size: 3 }, { path: 'docs/a.md', size: 5 }, { path: 'docs/b.md', size: 7 },
  { path: 'docsx.md', size: 2 }, { path: 'one/stray.ts', size: 1 },
] as const;
const repositories = [{ path: 'one', repositoryId: 'r1' }, { path: 'nested/two', repositoryId: 'r2' }] as const;

let asked = false;
let directory: Directory = '';
let mode: Mode = 'census';
let listed: string[] = [];
let page: FolderPage | undefined;

export const ask = (notes: boolean, docs: boolean, sibling: boolean, stray: boolean, nested: boolean,
  where: Directory, how: Mode) => {
  if (asked) return;
  asked = true;
  directory = where;
  mode = how;
  const held = files.filter(({ path }) =>
    path === 'notes.txt' ? notes : path.startsWith('docs/') ? docs : path === 'docsx.md' ? sibling : stray);
  listed = held.map(({ path }) => path);
  page = folderSurvey(
    { files: held, repositories: nested ? repositories : repositories.slice(0, 1), truncated: false, partial: false },
    { directory: where, offset: 0, branches: how === 'branches', ...(how === 'search' && { search: 'a' }), ...(how === 'files' && { filesOnly: true }) },
  );
};

const beneath = (path: string) => directory === '' || path.startsWith(directory + '/');
const listedBeneath = () => listed.filter(path => beneath(path) && !path.startsWith('one/'));
const shown = () => page?.state === 'page' ? page.entries : [];

/** A plain folder has no Git history or search index, so those reads are refused rather than answered empty. */
export const gitModesAreRefused = () => !asked || (mode !== 'branches' && mode !== 'search') ||
  (page?.state === 'refused' && page.cause === 'invalid-input');
export const anEntranceIsNoDirectory = () => !asked || directory !== 'one' || mode === 'branches' || mode === 'search' ||
  (page?.state === 'refused' && page.cause === 'missing');
export const everyEntryStaysInTheDirectory = () => shown().every(entry => beneath(entry.path) && entry.path !== directory);
export const aRepositoryHoldsNoFilesHere = () => shown().every(entry => !entry.repository || entry.files === 0);
/** The files a census counts are the listed files beneath the directory, never a repository's own. */
export const theCensusCountsListedFiles = () => page?.state !== 'page' || mode !== 'census' ||
  shown().reduce((sum, entry) => sum + entry.files, 0) === listedBeneath().length;
export const aPageFitsItsTotal = () => page?.state !== 'page' || (page.entries.length <= Math.min(folderPageSize, page.total) &&
  new Set(page.entries.map(entry => entry.path)).size === page.entries.length);
