// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Run production repository routing against every folder a thread can stand in. The thread folder
// is /p. A symlinked folder resolves to /real/p, which is the root T3 registers. Other repositories sit at /a and /b.
// `ask` is chooseRepository() behind selectRepository() in plugin/t3/src/workspaceScope.ts. Which checkout a saved
// citation is compared in is citedCheckout.tla.ts.
// `save` is an impact read of a plain folder holding repositories a and b, each with the same relative path and the same
// bytes, then the remember command validated by citationVerdict() in src/citation.ts. T3 answers for a repository it
// registers for the thread (DomainCommit routes the ID through its thread repository read) and refuses any other ID.
import { chooseRepository, citationVerdict, type RegisteredCheckout } from '../src/core/repositoryRouting.ts';

type Folder = 'registered' | 'symlinked' | 'plain' | 'unregisteredGit';
type Others = 'none' | 'one' | 'two';
type Named = 'none' | 'listed' | 'unlisted';
let folder: Folder | 'idle' = 'idle';
let others: Others = 'none';
let named: Named = 'none';
let listed = '';
let state = 'idle';
let chosen = '';

export const ask = (where: Folder, around: Others, name: Named) => {
  if (folder !== 'idle') return;
  folder = where;
  others = around;
  named = name;
  const physical = where === 'symlinked' ? '/real/p' : '/p';
  const rows: RegisteredCheckout[] = [];
  if (where === 'registered' || where === 'symlinked') rows.push({ id: 'own', root: physical, physical });
  if (around !== 'none') rows.push({ id: 'a', root: '/a', physical: '/a' });
  if (around === 'two') rows.push({ id: 'b', root: '/b', physical: '/b' });
  listed = rows.at(-1)?.id ?? '';
  const repository = name === 'none' ? undefined : name === 'listed' && listed ? listed : 'withdrawn';
  const git = where !== 'plain';
  const result = chooseRepository({ path: '/p', physical, git }, rows, repository);
  state = result.state;
  chosen = result.state === 'selected' ? result.repository ?? 'thread' : '';
};

const asked = (where: Folder) => folder === where && named === 'none';
export const anExplicitIdIsExact = () => folder === 'idle' || named === 'none' ||
  (named === 'listed' && listed ? state === 'selected' && chosen === listed : state === 'unknown');
/** The thread's registered checkout answers, also when its folder is a symlink to Git's root. */
export const theThreadsOwnRepositoryAnswers = () => !(asked('registered') || asked('symlinked')) || chosen === 'own';
export const severalRepositoriesAreNeverGuessed = () => !asked('plain') || others !== 'two' || state === 'ambiguous';
export const aLoneRepositoryAnswers = () => !asked('plain') || others !== 'one' || chosen === 'a';
export const anUnregisteredCheckoutAnswersForItself = () => !asked('unregisteredGit') || chosen === 'thread';
export const anEmptyPlainFolderAnswersForItself = () => !asked('plain') || others !== 'none' || chosen === 'thread';

type Repository = 'a' | 'b';
let read: Repository | 'none' | 'idle' = 'idle';
let saveNamed: Repository | 'none' | 'foreign' = 'none';
let edited = false;
let cited = false;
let verdict: 'none' | 'saved' | 'conflict' | 'unavailable' = 'none';

export const save = (from: Repository | 'none', name: Repository | 'none' | 'foreign', edit: boolean) => {
  if (read !== 'idle') return;
  read = from;
  saveNamed = name;
  edited = edit;
  const rows: RegisteredCheckout[] = [{ id: 'a', root: '/a', physical: '/a' }, { id: 'b', root: '/b', physical: '/b' }];
  const selection = chooseRepository({ path: '/p', physical: '/p', git: false }, rows, from === 'none' ? undefined : from);
  // Impact asks for a repository instead of reading one, so there is nothing to cite.
  if (selection.state !== 'selected' || selection.repository === undefined) return;
  const citation = { worktree: selection.repository, digest: 'D' };
  cited = true;
  // Both repositories hold the same bytes at this path. Only the one that was read may change after the read.
  const digestOf = (repository: Repository) => edit && repository === selection.repository ? 'E' : 'D';
  const answer = name === 'a' || name === 'b' ? { state: 'ready', worktree: name, digest: digestOf(name) }
    // A plain folder is no checkout, and T3 lists no repository by a foreign ID.
    : { state: 'unavailable' };
  verdict = citationVerdict(answer, citation);
};

export const anEditAfterTheReadIsRefused = () => verdict !== 'saved' || !edited;
export const anotherRepositoryWithTheSameBytesNeverSaves = () =>
  !cited || (saveNamed !== 'a' && saveNamed !== 'b') || saveNamed === read || verdict === 'conflict';
export const anUnnamedOrForeignSaveIsRefused = () => !cited || (saveNamed !== 'none' && saveNamed !== 'foreign') || verdict === 'unavailable';
export const severalRepositoriesGiveNothingToCite = () => read !== 'none' || !cited;
export const theReadRepositoryAcceptsItsOwnBytes = () => !cited || saveNamed !== read || edited || verdict === 'saved';
