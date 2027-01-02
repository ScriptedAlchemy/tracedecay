import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from '@rstest/core';
import { ThreadId } from '@t3tools/contracts';
import { FeatureEvidenceError, FeatureEvidenceWorkspace, type FeatureEvidence } from '@t3tools/plugin-api/feature-evidence';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import type { RepositorySurvey } from '../../../../dashboard/src/workspaces/agents/squad/model.ts';
import { agentWork } from '../../../../dashboard/src/workspaces/agents/squad/agentState.ts';
import { fileAddress, type DistrictSite } from '../../../../dashboard/src/workspaces/agents/squad/village/coastalDistrict.ts';
import { residentPosts } from '../../../../dashboard/src/workspaces/agents/squad/village/residentTravel.ts';
import type { Resident } from '../../../../dashboard/src/workspaces/agents/squad/village/residents.ts';
import { readThread } from '../../src/evidence.ts';
import { squadForProject, threadKey } from '../../src/projection.ts';

// What real Claude agents left in T3, and where the world puts them. The fixture's own header says what it holds.

type Row = {
  id: string; runId?: string | null; nodeId?: string | null; type?: string; status?: string; title?: string; projectId?: string;
  fileName?: string; kind?: string; rootNodeId?: string | null; pendingBackgroundTasks?: unknown[];
};
type Logged = { sequence: number; at: string; event: string; threadId?: string; projectId?: string; entityId?: string; kind?: string; record?: Row };
type Step = { at: string; threadId: string; rewound?: true; record: Row };
type Evidence = FeatureEvidence['Service'];
type Answer<Method extends keyof Evidence> = NonNullable<Evidence[Method]> extends (...args: never[]) => Effect.Effect<infer A, unknown> ? A : never;

const { projects, log, steps }: { projects: { projectId: string; workspaceRoot: string }[]; log: Logged[]; steps: Step[] } =
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../fixtures/recordedClaudeRun.json'), 'utf8'));

const working = ['pending', 'running', 'waiting'];
const tools = ['command_execution', 'file_search', 'web_search', 'dynamic_tool'];
const filters: Record<string, (row: Row) => boolean> = {
  'file-changes': ({ type }) => ['file_change', 'checkpoint'].includes(type!),
  'active-tools': ({ type, status }) => ['file_change', ...tools].includes(type!) && working.includes(status!),
  'finished-tools': ({ type, status }) => tools.includes(type!) && !working.includes(status!),
};
const isActive = (kind: string, { status, pendingBackgroundTasks }: Row) =>
  kind === 'run' ? ['queued', 'preparing', 'starting', ...working].includes(status!)
    : kind === 'provider-thread' ? status === 'active' || !!pendingBackgroundTasks?.length : working.includes(status!);

/** What T3 held for one thread at one moment, answered as its evidence service answers. It never makes up a record. */
function recorded(threadId: string, until: string): Evidence {
  const tables = new Map<string, Map<string, Row>>();
  const save = (kind: string, row: Row) => tables.set(kind, (tables.get(kind) ?? new Map<string, Row>()).set(row.id, row));
  const past = log.filter(({ at }) => at <= until);
  const writes = [...past, ...steps.filter(({ at }) => at <= until).map(step => ({ ...step, kind: 'turn-item' }))]
    .filter(write => write.threadId === threadId).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  for (const { kind, record } of writes) if (kind && record) save(kind, record);
  const thread = tables.get('thread')!.get(threadId)!;
  const { workspaceRoot } = projects.find(({ projectId }) => projectId === thread.projectId)!;
  const watermark = past.at(-1)!.sequence, revision = `core:2:${watermark}`;
  const changes = past.filter(row => row.threadId === threadId || row.projectId === thread.projectId).map(row => ({
    sequence: row.sequence, subject: row.threadId ? 'thread' : 'project', eventType: row.event, entityId: row.entityId ?? null }));
  const rows = (kind: string) => [...tables.get(kind)?.values() ?? []].sort((a, b) => a.id < b.id ? -1 : 1);
  return {
    readWorkspace: Effect.succeed(Schema.decodeUnknownSync(FeatureEvidenceWorkspace)({
      scope: { environmentId: 'environment', projectId: thread.projectId, threadId }, revision, watermark,
      projectTitle: 'Project', threadTitle: thread.title, workspaceRoot, cwd: workspaceRoot, worktreePath: null, branch: 'master',
      projectArchived: false, projectDeleted: false, threadDeleted: false, threadArchived: false,
    })),
    readCheckoutIdentity: () => Effect.succeed({ digest: 'a'.repeat(64), binding: 'b'.repeat(64) }),
    readLatestCompaction: () => Effect.succeed({ _tag: 'absent', revision }),
    query({ kind, activeOnly, turnItemFilter, limit }) {
      const items = rows(kind).filter(row => (!activeOnly || isActive(kind, row)) && (!turnItemFilter || filters[turnItemFilter]!(row)));
      assert.ok(items.length <= limit, 'The run is short enough for one page');
      return Effect.succeed({ revision, watermark, nextCursor: null, completeness: 'complete',
        items: items.map(row => ({ id: row.id, runId: row.runId ?? null, characters: JSON.stringify(row).length })) } as Answer<'query'>);
    },
    readRecord({ kind, id, offset, limit }) {
      const json = JSON.stringify(tables.get(kind)?.get(id));
      if (!json) return Effect.fail(new FeatureEvidenceError({ reason: 'not-found' }));
      const nextOffset = offset + limit < json.length ? offset + limit : null;
      return Effect.succeed({ revision, encoding: 'orchestration-v2-json', json: json.slice(offset, offset + limit), characters: json.length,
        nextOffset, completeness: nextOffset === null ? 'complete' : 'more' });
    },
    readRecords({ kind, ids }) {
      const found = ids.flatMap(id => { const json = JSON.stringify(tables.get(kind)?.get(id)); return json ? [{ id, json, characters: json.length }] : []; });
      return Effect.succeed({ revision, records: found,
        omitted: ids.filter(id => !found.some(row => row.id === id)).map(id => ({ id, reason: 'not-found' })) } as Answer<'readRecords'>);
    },
    readChanges({ afterSequence, throughSequence = watermark, limit }) {
      const pending = changes.filter(({ sequence }) => sequence > afterSequence), more = pending.length > limit;
      const items = pending.slice(0, limit);
      return Effect.succeed({ items, throughSequence, prunedThroughSequence: 0, nextSequence: more ? items.at(-1)!.sequence : throughSequence,
        completeness: more ? 'more' : 'complete' } as Answer<'readChanges'>);
    },
    readLinkedPullRequest: () => assert.fail('No thread of this run links a pull request'),
  };
}

/** Each finished edit, at the moment T3 saved its end. */
const edits = [...log, ...steps].flatMap(({ threadId, at, record }) =>
  record?.type === 'file_change' && record.status === 'completed' ? [{ threadId: threadId!, file: record.fileName!, at }] : [])
  .sort((a, b) => a.at < b.at ? -1 : 1);
const projectOf = (threadId: string) => projects.find(({ projectId }) =>
  projectId === log.find(row => row.threadId === threadId && row.kind === 'thread')!.record!.projectId)!;
const local = (threadId: string, file: string) => file.slice(projectOf(threadId).workspaceRoot.length + 1);

/** The building at which the world shows each agent of a thread's project, and why, at one moment of the run. */
async function world(threadId: string, until: string) {
  const { projectId } = projectOf(threadId);
  const ids = log.filter(row => row.event === 'thread.created' && row.at <= until && row.record?.projectId === projectId).map(row => row.threadId!);
  const threads = await Effect.runPromise(Effect.forEach(ids, id => readThread(recorded(id, until), ThreadId.make(id), undefined, undefined,
    other => Effect.succeed(recorded(other, until)))));
  const squad = squadForProject(projectId, threads, false), { work } = agentWork(squad);
  const { checkout } = squad.actors[0]!;
  const survey = { checkoutId: checkout!.id, branch: checkout!.branch, head: null } as RepositorySurvey;
  const files = new Set([...log, ...steps].flatMap(({ record }) => record?.type === 'file_change' ? [record.fileName!] : []));
  const sites = [...files].map(file => local(threadId, file))
    .map(path => ({ key: fileAddress(checkout!.id, path), entry: { path, folder: false } })) as unknown as DistrictSite[];
  const people = squad.actors.map(actor => ({ actor, active: work.get(actor.id)!.active, requests: work.get(actor.id)!.requests.length })) as unknown as Resident[];
  const posts = new Map(residentPosts(people, sites, survey, projectId).map(({ row, visit }) => [row.actor.id, [visit.reason, visit.key]]));
  return { squad, posts, building: (file: string) => fileAddress(checkout!.id, local(threadId, file)) };
}

test('the run holds seven finished edits, and T3 kept a node only for the subagent’s', () => {
  assert.equal(edits.length, 7);
  const nodes = new Set(log.flatMap(({ kind, record }) => kind === 'node' ? [record!.id] : []));
  const kept = [...log, ...steps].filter(({ record }) => record?.type === 'file_change' && record.status === 'completed' && nodes.has(record.nodeId!));
  assert.deepEqual(new Set(kept.map(({ threadId }) => threadId)), new Set(['thread:subagent:child1']));
});

for (const { threadId, file, at } of edits)
  test(`${at.slice(11, 19)}: the agent stands at ${file.split('/').at(-1)} once its edit ends`, async () => {
    const { posts, building } = await world(threadId, at);
    assert.deepEqual(posts.get(threadKey(threadId)), ['Last edit', building(file)]);
  });

for (const { threadId, at, record } of steps.filter(({ rewound }) => rewound))
  test(`${at.slice(11, 19)}: the agent stands at ${record.fileName!.split('/').at(-1)} while its edit waits for an approval`, async () => {
    const asked = log.find(row => row.threadId === threadId && row.at >= at && row.kind === 'runtime-request')!;
    const { posts, building, squad } = await world(threadId, asked.at);
    assert.deepEqual(posts.get(threadKey(threadId)), ['Editing now', building(record.fileName!)]);
    assert.deepEqual(squad.requests.map(({ implicated, target }) => [implicated?.actorId, target]).at(-1),
      [threadKey(threadId), { kind: 'file', path: local(threadId, record.fileName!) }]);
  });

test('an edit that T3’s own records do not tie to the turn of its thread is nobody’s', async () => {
  const { threadId, at } = edits[0]!, source = recorded(threadId, at);
  const editsOf = async (change: (kind: string, row: Row) => Row | undefined) => {
    const readRecords: typeof source.readRecords = input => Effect.map(source.readRecords!(input), batch => {
      const records = batch.records.flatMap(({ id, json }) => {
        const row = change(input.kind, JSON.parse(json)), text = JSON.stringify(row);
        return row ? [{ id, json: text, characters: text.length }] : [];
      });
      return { ...batch, records, omitted: input.ids.filter(id => !records.some(row => row.id === id)).map(id => ({ id, reason: 'not-found' as const })) };
    });
    const { actors: [actor] } = await Effect.runPromise(readThread({ ...source, readRecords }, ThreadId.make(threadId)));
    return [actor!.files?.length ?? 0, actor!.editsIncomplete];
  };
  assert.deepEqual(await editsOf((_, row) => row), [1, undefined]);
  assert.deepEqual(await editsOf((kind, row) => kind === 'run' ? undefined : row), [0, true], 'T3 shows no such run');
  assert.deepEqual(await editsOf((kind, row) => kind === 'run' ? { ...row, rootNodeId: 'node:run:other' } : row), [0, true], 'the run has another root');
  assert.deepEqual(await editsOf((kind, row) => kind === 'node' && row.id.startsWith('node:run:') ? { ...row, kind: 'subagent' } : row), [0, true],
    'the root is no turn');
});

test('every agent stands at its latest work when the run is over', async () => {
  const titled = (name: string) => log.findLast(row => row.kind === 'thread' && row.record!.title === name)!.threadId!;
  for (const [name, reason, file] of [
    ['readPages.ts page read cap', 'Last read', 'plugin/t3/src/readPages.ts'],
    // It read this file for the edit that nobody approved.
    ['Bramblewick plugin comment edits', 'Last read', 'plugin/t3/src/bramblewickScreen.ts'],
    ['Comment formatBytes, scriptNumber', 'Last read', 'packages/shared/src/formatBytes.ts'],
    ['JSDoc for exported functions', 'Last edit', 'plugin/t3/src/projection.ts'],
    // Its lead went on editing. What the lead did is no reason to lose the subagent's own edit.
    ['Comment first export in loom/project.ts', 'Last edit', 'plugin/t3/src/loom/project.ts'],
  ] as const) {
    const threadId = titled(name), { squad, posts, building } = await world(threadId, log.at(-1)!.at);
    assert.deepEqual(posts.get(threadKey(threadId)), [reason, building(`${projectOf(threadId).workspaceRoot}/${file}`)], name);
    assert.ok(!squad.coverage.reasons.some(gap => gap.includes('no known actor')), name);
  }
});
