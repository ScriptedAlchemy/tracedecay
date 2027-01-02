import { expect, it } from 'vitest';
import { agentWord } from './agentState.ts';
import { actorLabel, sessionDiscriminators, type Actor } from './model.ts';

function actor(id: string, name: string): Actor {
  return {
    id,
    name,
    provider: 'codex',
    parentId: null,
    link: 'root',
    status: null,
    startedAt: null,
    endedAt: null,
  };
}

const session = (id: string) => JSON.stringify(['project', 'codex', id]);

it('separates agents that share a name with the part of the session id they differ in', () => {
  const labels = sessionDiscriminators([
    actor(session('session.dense.ingest-01'), 'ingest-worker'),
    actor(session('session.dense.ingest-02'), 'ingest-worker'),
    actor(session('session.dense.ingest-01.probe'), 'ingest-probe'),
  ]);
  expect(labels.get(session('session.dense.ingest-01'))).toBe('ingest-01');
  expect(labels.get(session('session.dense.ingest-02'))).toBe('ingest-02');
});

it('leaves a name alone while no other agent shares it', () => {
  const labels = sessionDiscriminators([actor(session('session.a'), 'Scout'), actor(session('session.b'), 'Lead')]);
  expect([...labels]).toEqual([]);
});

it('stops disambiguating a name once the other agent with it leaves', () => {
  const first = actor(session('session.dense.ingest-01'), 'ingest-worker');
  const second = actor(session('session.dense.ingest-02'), 'ingest-worker');
  expect(sessionDiscriminators([first, second]).size).toBe(2);
  expect(sessionDiscriminators([first]).size).toBe(0);
});

it('takes more of the id when one segment is not enough to tell sessions apart', () => {
  const labels = sessionDiscriminators([
    actor(session('thread.alpha.run.01'), 'worker'),
    actor(session('thread.beta.run.01'), 'worker'),
  ]);
  expect(labels.get(session('thread.alpha.run.01'))).toBe('alpha.run.01');
  expect(labels.get(session('thread.beta.run.01'))).toBe('beta.run.01');
});

it('keeps an agent with an id it cannot read out of the disambiguation', () => {
  const labels = sessionDiscriminators([
    actor('not json', 'worker'),
    actor(session('session.b'), 'worker'),
  ]);
  expect([...labels.keys()]).toEqual([session('session.b')]);
});

it('reads a name with and without a discriminator', () => {
  const scout = actor(session('session.a'), 'Scout');
  const worker = actor(session('session.b'), 'worker');
  const labels = sessionDiscriminators([worker, actor(session('session.c'), 'worker')]);
  expect(actorLabel(scout, labels)).toBe('Scout');
  expect(actorLabel(worker, labels)).toBe('worker · b');
});

it('distinguishes a retained session from an unavailable live status', () => {
  const live = actor('thread', 'Agent');
  const word = (row: Actor) => agentWord({ actor: row, active: [], requests: 0 });
  expect(word(live)).toBe('Status unavailable');
  expect(word({ ...live, retained: true })).toBe('');
});

it('distinguishes the same session identifier across providers', () => {
  const first = actor(session('id'), 'Agent');
  const second = { ...first, provider: 'claude', id: JSON.stringify(['project', 'claude', 'id']) };
  const labels = sessionDiscriminators([first, second]);
  expect(actorLabel(first, labels)).not.toEqual(actorLabel(second, labels));
});
