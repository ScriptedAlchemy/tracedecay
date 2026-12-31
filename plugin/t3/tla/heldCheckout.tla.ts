// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Whether a code read may show its answer, while the thread that asked keeps working. `begin` is the first workspace read
// of codeQuery, codeSource and impact, and `finish` the one after the worker replied. Both use sameCheckout().
import { openWorkspace, repositoryRoot, sameCheckout } from '../src/core/checkoutScope.ts';

type Root = '/project/nested' | '/project/moved';
type Workspace = {
  cwd: string; workspaceRoot: string; worktreePath: null | '/worktree'; revision: 'r0' | 'r1' | 'r2';
  threadArchived: boolean; repositories: { id: 'nested'; root: Root }[];
};

let now: Workspace = { cwd: '/project', workspaceRoot: '/project', worktreePath: null, revision: 'r0', threadArchived: false,
  repositories: [{ id: 'nested', root: '/project/nested' }] };
let asked: 'none' | 'own' | 'nested' = 'none';
let before: Workspace = now;
let reply: 'none' | 'shown' | 'refused' = 'none';
// Whether anything about the checkout itself differed when the reply left.
let moved = false;

const selected = () => asked === 'nested' ? 'nested' : undefined;

export const record = () => {
  if (now.revision === 'r2') return;
  now = { ...now, revision: now.revision === 'r0' ? 'r1' : 'r2' };
};
export const archive = (value: boolean) => { now = { ...now, threadArchived: value }; };
export const register = (root: 'gone' | Root) => { now = { ...now, repositories: root === 'gone' ? [] : [{ id: 'nested', root }] }; };
export const handOff = (worktreePath: null | '/worktree') => { now = { ...now, worktreePath, cwd: worktreePath ?? '/project' }; };

export const begin = (repository: 'own' | 'nested') => {
  if (asked !== 'none' || !openWorkspace(now)) return;
  if (repository === 'nested' && repositoryRoot(now, 'nested') === undefined) return;
  asked = repository;
  before = now;
  reply = 'none';
};

export const finish = () => {
  if (asked === 'none') return;
  const root = (workspace: Workspace) => asked === 'own' ? workspace.cwd : workspace.repositories[0]?.root;
  moved = now.threadArchived || now.worktreePath !== before.worktreePath || root(now) !== root(before);
  reply = sameCheckout(before, now, selected()) ? 'shown' : 'refused';
  asked = 'none';
};

export const aChangedCheckoutIsNeverShown = () => reply !== 'shown' || !moved;
/** Messages and other tool calls of the same thread refuse nothing. */
export const anUnchangedCheckoutIsShown = () => reply !== 'refused' || moved;
