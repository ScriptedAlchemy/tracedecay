// Check with `node plugin/t3/tla/checkModels.mjs`.
//
// Two agents of one project, and what the world says about each. Agent `one` runs turns, edits two files, searches,
// and can lose the record of an edit. T3 keeps a node for its edits of `a.ts` and leaves those of `b.ts` to their items,
// so every order of the two kinds is walked without a state for each. Either can be stopped on a request. T3 names the agent of a request, or only
// the thread that holds it. Each rule compares what the production code answers with what really happened, which the
// actions keep apart in `truth`.
import { agentState, agentWork, needsYou } from '../../../dashboard/src/workspaces/agents/squad/agentState.ts';
import { lastEdit, observedDestination } from '../../../dashboard/src/workspaces/agents/squad/village/workPlace.ts';
import { omittedStep, type StepItem, type WorkNode } from '../src/omittedStep.ts';
import type { Actor, AttentionRequest, FileObservation, Operation } from '../../../dashboard/src/workspaces/agents/squad/model.ts';

type File = 'a.ts' | 'b.ts';
type Name = 'one' | 'two';
type Edit = { file: File; at: number; status: 'running' | 'completed' | 'failed' };

let clock = 0;
let running = false;
let edits: Edit[] = [];
/** A search or a read elsewhere left a hole in the history. */
let hole = false;
/** An edit was recorded without its file. */
let lost = false;
let asked: { agent: Name; at: number; named: boolean }[] = [];
/** What really happened: the file whose edit finished last, or `unknown` once that record was lost. */
let truth: File | 'none' | 'unknown' = 'none';

const time = (at: number) => `2026-12-22T00:00:0${at}.000Z`;
const id = (name: Name) => JSON.stringify(['thread', name]);
const row = (name: Name, rest: Partial<Actor>): Actor => ({ id: id(name), threadId: name, name, provider: 'claudeAgent', parentId: null,
  link: 'root', status: null, startedAt: null, endedAt: null, checkout: { id: 'work', name: 'work', branch: 'main' }, ...rest });
const turn = { id: 'root', threadId: 'one', runId: 'run', parentNodeId: null, rootNodeId: 'root', kind: 'root_turn', status: 'running', nativeItemRef: null } as unknown as WorkNode;
const run = { id: 'run', threadId: 'one', rootNodeId: 'root', status: 'running' } as unknown as Parameters<typeof omittedStep>[1];
/** Whether the plugin can tell whose edit this is: T3 keeps its node, or the edit and its run say enough to put it back. */
const owned = ({ file, at, status }: Edit) => file === 'a.ts' ||
  omittedStep({ nodeId: `call-${at}`, threadId: 'one', runId: 'run', status } as unknown as StepItem, run, turn)?.parentNodeId === turn.id;
const observed = (): Actor[] => [row('one', {
  status: running ? 'running' : 'completed', ...(hole && { historyIncomplete: true as const }),
  ...((lost || !edits.every(owned)) && { editsIncomplete: true as const }),
  files: edits.filter(owned).map(({ file, at, status }): FileObservation =>
    ({ id: `edit-${at}`, kind: 'file_change', path: file, status, at: time(at), checkoutId: 'work' })),
}), row('two', { status: 'running' })];
const calls = (): Operation[] => edits.filter(edit => edit.status === 'running' && owned(edit)).map(({ file, at }) => ({
  id: `call-${at}`, actorId: id('one'), kind: 'file_change', label: 'Editing files', status: 'running',
  target: { path: file, checkoutId: 'work', at: time(at) } }));
const requests = (): AttentionRequest[] => asked.map(({ agent, at, named }) => ({
  owner: { environmentId: 'env', projectId: 'project', threadId: agent, requestId: `request-${at}` },
  implicated: named ? { actorId: id(agent), precision: 'exact' } : null,
  kind: 'file-change', reason: null, at: time(at), response: { type: 'live' } }));
const world = () => {
  const actors = observed(), { work } = agentWork({ actors, operations: calls(), requests: requests() });
  return actors.map(actor => {
    const { active, requests } = work.get(actor.id)!;
    return { actor, active, requests: requests.length, asked: requests[0]?.at };
  });
};
const current = () => edits.find(({ status }) => status === 'running');

export const begin = (file: File) => {
  if (current() || clock === 4) return;
  clock += 1;
  running = true;
  edits = [...edits, { file, at: clock, status: 'running' }];
};
export const finish = (status: 'completed' | 'failed') => {
  const edit = current();
  if (!edit || asked.some(({ agent }) => agent === 'one')) return;
  edits = edits.map(each => each === edit ? { ...each, status } : each);
  if (status === 'completed') truth = edit.file;
};
/** The call finishes, but T3 records no file for it. */
export const lose = () => {
  const edit = current();
  if (!edit || asked.some(({ agent }) => agent === 'one')) return;
  edits = edits.filter(each => each !== edit);
  lost = true;
  truth = 'unknown';
};
export const search = () => { hole = true; };
export const endTurn = () => { if (!current()) running = false; };
export const ask = (agent: Name, named: boolean) => {
  if (clock === 4 || asked.some(each => each.agent === agent)) return;
  clock += 1;
  asked = [...asked, { agent, at: clock, named }];
};
export const answer = (agent: Name) => { asked = asked.filter(each => each.agent !== agent); };

export const aRequestOutranksEveryActivity = () => world().every(row =>
  (agentState(row) === 'needs-you') === asked.some(({ agent }) => agent === row.actor.threadId));
export const whoeverWaitedLongestComesFirst = () =>
  needsYou(world()).map(({ actor }) => actor.threadId).join() === asked.map(({ agent }) => agent).join();
export const aFinishedEditPlacesItsAgent = () => {
  const [one] = world();
  if (current() || truth === 'none' || truth === 'unknown') return true;
  const place = observedDestination(one!);
  return lost ? place === undefined : place?.path === truth;
};
export const aLostEditPlacesNobody = () => !lost || !!current() || observedDestination(world()[0]!) === undefined;
export const onlyAFinishedEditProvesABench = () => {
  const edit = lastEdit(observed()[0]!);
  return edit === undefined ? edits.every(({ status }) => status !== 'completed') : edit.status === 'completed' && (truth === 'unknown' || edit.path === truth || lost);
};
export const anUnfinishedEditSaysSo = () => {
  const edit = current();
  return !edit || observedDestination(world()[0]!)?.reason === 'Editing now';
};
