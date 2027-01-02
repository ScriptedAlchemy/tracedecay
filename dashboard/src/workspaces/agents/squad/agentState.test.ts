import { expect, it } from 'vitest';
import type { Actor, AttentionRequest, Operation } from './model.ts';
import { agentState, agentWord, agentWork, needsYou, recordWord, requestWords } from './agentState.ts';

const actor = (change: Partial<Actor> = {}): Actor => ({ id: '["thread","one"]', threadId: 'one', name: 'One', provider: 'claudeAgent',
  parentId: null, link: 'root', status: null, startedAt: null, endedAt: null, ...change });
const call: Operation = { id: 'edit', actorId: '["thread","one"]', kind: 'file_change', label: 'Editing files', status: 'running' };
const ask = (requestId: string, threadId = 'one', change: Partial<AttentionRequest> = {}): AttentionRequest => ({
  owner: { environmentId: 'env', projectId: 'project', threadId, requestId }, implicated: null, kind: 'file-change', reason: null,
  response: { type: 'live' }, ...change });

it('puts a request before every other state, and uses T3’s words', () => {
  const ended = (status: 'completed' | 'failed' | 'interrupted') => ({ lastRun: { status, at: '2026-12-22T00:00:00Z' } });
  const words = (change: Partial<Actor>, active: Operation[] = []) => agentWord({ actor: actor(change), active, requests: 0 });
  expect(words({ status: 'running' })).toBe('Working');
  expect(words({}, [call])).toBe('Working');
  expect(words({ status: 'pending' })).toBe('Queued');
  expect(words({ status: 'waiting' }, [call])).toBe('Waiting');
  expect(words({ status: 'completed' })).toBe('Done');
  expect(words({ quiet: true, ...ended('completed') })).toBe('Done');
  expect(words({ settled: true, ...ended('failed') })).toBe('Done');
  expect(words({ status: 'interrupted' })).toBe('Paused');
  expect(words({ quiet: true, ...ended('interrupted') })).toBe('Paused');
  expect(words({ quiet: true, ...ended('failed') })).toBe('Failed');
  expect(words({ quiet: true })).toBe('');
  expect(words({})).toBe('Status unavailable');
  for (const status of ['running', 'waiting', 'failed', 'completed', null])
    expect(agentState({ actor: actor({ status, settled: true }), active: [call], requests: 1 })).toBe('needs-you');
});

it('lists whoever has waited longest first, and only agents that are stopped', () => {
  const row = (id: string, requests: number, asked?: string) => ({ actor: actor({ id }), active: [call], requests, asked });
  const rows = [row('new', 1, '2026-12-22T00:05:00Z'), row('busy', 0), row('untimed', 1), row('old', 2, '2026-12-22T00:01:00Z')];
  expect(needsYou(rows).map(({ actor: { id } }) => id)).toEqual(['old', 'new', 'untimed']);
});

it('charges a request to the agent T3 names, else to the thread that holds it, and to one of them only', () => {
  const lead = actor(), child = actor({ id: '["thread","child"]', threadId: 'child' });
  const named = ask('named', 'one', { implicated: { actorId: child.id, precision: 'exact' }, at: '2026-12-22T00:02:00Z' });
  const held = ask('held', 'one', { at: '2026-12-22T00:01:00Z' }), gone = ask('gone', 'elsewhere');
  const { work, unowned } = agentWork({ actors: [lead, child], operations: [call, { ...call, id: 'done', status: 'completed' }],
    requests: [named, held, { ...held }, gone] });
  expect(work.get(lead.id)).toEqual({ active: [call], requests: [held] });
  expect(work.get(child.id)).toEqual({ active: [], requests: [named] });
  expect(unowned).toEqual([gone]);
});

it('says what a request wants in a sentence, and never an identifier or a kind code', () => {
  const words = (change: Partial<AttentionRequest>) => requestWords(ask('runtime-request:0c2f', 'one', change));
  expect(words({ target: { kind: 'file', path: 'src/readPages.ts' } })).toEqual({ wants: 'Wants to edit readPages.ts', about: 'src/readPages.ts' });
  expect(words({ target: { kind: 'file', path: 'src/readPages.ts', more: 2 } }).wants).toBe('Wants to edit readPages.ts and 2 more files');
  expect(words({ target: { kind: 'file', path: 'notes.md', outside: true } }).wants).toBe('Wants to edit notes.md, outside this project');
  expect(words({ kind: 'command', reason: 'Needs the network', target: { kind: 'command', text: 'pnpm test' } }))
    .toEqual({ wants: 'Wants to run a command', about: 'pnpm test' });
  expect(words({ kind: 'user_input', reason: 'Which port?' })).toEqual({ wants: 'Has a question for you', about: 'Which port?' });
  for (const kind of ['file-change', 'file-read', 'command', 'permission', 'mcp-elicitation', 'dynamic_tool_call', 'user_input', 'auth_refresh', 'made_up'])
    expect(JSON.stringify(words({ kind }))).not.toMatch(/[a-z][-_][a-z]|0c2f/);
});

it('names how a record ended without calling a stopped call paused', () => {
  expect(['completed', 'failed', 'cancelled', 'interrupted', 'running', 'pending', 'made_up'].map(recordWord))
    .toEqual(['Done', 'Failed', 'Stopped', 'Stopped', 'Working', 'Queued', '']);
});
