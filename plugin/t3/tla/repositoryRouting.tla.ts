// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Run production repository routing against every folder a thread can stand in. The thread folder
// is /p. A symlinked folder resolves to /real/p, which is the root T3 registers. Other repositories sit at /a and /b.
// `ask` is chooseRepository() behind selectRepository() in plugin/t3/src/workspaceScope.ts. Which checkout a saved
// citation is compared in is citedCheckout.tla.ts.
import { chooseRepository, type RegisteredCheckout } from '../src/core/repositoryRouting.ts';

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
