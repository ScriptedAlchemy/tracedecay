// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Run production repository routing and citation states against every folder a thread can stand in. The thread folder
// is /p. A symlinked folder resolves to /real/p, which is the root T3 registers. Other repositories sit at /a and /b.
// `ask` is chooseRepository() behind selectRepository() in plugin/t3/src/workspaceScope.ts. `cite` compares one saved
// decision as impact sees it (one checkout) and as decision-search sees it (every checkout that answered).
import {
  chooseRepository, citationSource, citedState, type CitationState, type HeldFile, type RegisteredCheckout,
} from '../src/core/repositoryRouting.ts';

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

// Two checkouts with worktrees H (the thread's) and T. A decision cites H, T, or a removed checkout G.
type Cited = 'here' | 'there' | 'gone';
type Bytes = 'same' | 'edited';
type Answered = 'both' | 'here' | 'there' | 'none';
let cited: Cited | 'none' = 'none';
let bytes: Bytes = 'same';
let answered: Answered = 'none';
let impact: CitationState | '' = '';
let search: CitationState | '' = '';

export const cite = (which: Cited, change: Bytes, who: Answered) => {
  if (cited !== 'none') return;
  cited = which;
  bytes = change;
  answered = who;
  const decision = { path: 'f', worktree: which === 'here' ? 'H' : which === 'there' ? 'T' : 'G', digest: 'D' };
  // Only the cited checkout's file was edited after the decision was saved.
  const file = (worktree: string, mine: boolean): HeldFile => ({ path: 'f', worktree, digest: mine && change === 'edited' ? 'E' : 'D' });
  const files: HeldFile[] = [];
  if (who === 'both' || who === 'here') files.push(file('H', which === 'here'));
  if (who === 'both' || who === 'there') files.push(file('T', which === 'there'));
  const current = files.find(held => held.worktree === 'H') ?? null;
  impact = citationSource(decision, current);
  search = citedState(decision, files);
};

const holds = (where: 'here' | 'there') => answered === 'both' || answered === where;
/** Where impact can see the cited checkout, decision-search says the same thing about it. */
export const searchAgreesWithImpact = () => cited !== 'here' || !holds('here') || search === impact;
export const onlyTheCitedBytesMatch = () => search !== 'matching' ||
  (bytes === 'same' && cited !== 'gone' && cited !== 'none' && holds(cited));
/** Bytes are compared only with the checkout a citation names, so a removed checkout is never matching or changed. */
export const onlyTheCitedCheckoutIsCompared = () => (search !== 'matching' && search !== 'changed') ||
  (cited !== 'gone' && cited !== 'none' && holds(cited));
export const unavailableMeansNobodyAnswered = () => cited === 'none' || (search === 'unavailable') === (answered === 'none');
