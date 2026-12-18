import { describe, expect, it } from 'vitest';
import { resolveFixture } from '../../../../stories/fixtures/data.ts';
import {
  AnalyticsSubagentTreePayloadV1Schema,
  DashboardEnvelopeV1Schema,
} from '../../../contracts/generated.ts';
import type { DashboardScope } from '../../../data/scope/store.ts';
import { standaloneSquad } from './standalone.ts';

const envelope = DashboardEnvelopeV1Schema(AnalyticsSubagentTreePayloadV1Schema)
  .parse(resolveFixture('/api/plugins/analytics/subagent-tree'));
const project: DashboardScope = {
  kind: 'project', projectId: 'project-one', label: 'Project one', activation: 'selected',
};

describe('standalone Squad', () => {
  it('retains provider and project identity through relabeling and checks the typed delegation links', () => {
    const root = envelope.payload.nodes[0]!;
    const child = envelope.payload.nodes[1]!;
    const reading = {
      ...envelope,
      payload: {
        ...envelope.payload,
        nodes: [
          root,
          child,
          { ...root, provider: 'claude' },
          { ...child, provider: 'claude', session_id: 'cut', link: 'missing_parent' as const },
          { ...child, provider: 'claude', session_id: 'cycle', link: 'cycle' as const },
        ],
      },
    };
    const squad = standaloneSquad(project, reading)!;
    const [codex, delegate, claude, cut, cycle] = squad.actors;

    expect(new Set(squad.actors.map(({ id }) => id)).size).toBe(5);
    expect(delegate?.threadId).toBe(child.session_id);
    expect(delegate?.parentId).toBe(codex?.id);
    expect(delegate?.parentId).not.toBe(claude?.id);
    expect(cut).toMatchObject({ link: 'missing_parent', parentId: null });
    expect(cycle).toMatchObject({ link: 'cycle', parentId: null });
    expect(standaloneSquad({ ...project, label: 'Renamed', activation: 'active' }, reading)).toEqual(squad);
    expect(standaloneSquad({ ...project, projectId: 'project-two' }, reading)?.actors[0]?.id).not.toBe(codex?.id);
  });

  it('carries scan truncation and stale evidence with recorded timestamps and unknown activity', () => {
    const squad = standaloneSquad(project, {
      ...envelope,
      freshness: { ...envelope.freshness, state: 'stale' },
      payload: { ...envelope.payload, truncated: true },
    })!;

    expect(squad.coverage).toMatchObject({ actors: 'partial', operations: 'unavailable', requests: 'unavailable', stale: true });
    expect(squad.coverage.reasons).toContain('The retained session tree reached its scan limit.');
    expect(squad.actors[0]).toMatchObject({
      status: null,
      startedAt: '2025-10-09T08:53:20.000Z',
      endedAt: '2025-10-09T09:53:20.000Z',
    });
    expect(squad.actors[2]).toMatchObject({ status: null, endedAt: null });
    expect(squad.operations).toEqual([]);
    expect(squad.requests).toEqual([]);
  });

  it('distinguishes a partial envelope, a measured empty tree, and an unavailable reading', () => {
    const empty = { ...envelope.payload, nodes: [], sessions_read: 0 };
    const complete = { ...envelope, payload: empty, coverage: { ...envelope.coverage, completeness: 'complete' as const } };
    expect(standaloneSquad(project, complete)).toMatchObject({ actors: [], coverage: { actors: 'complete' } });
    expect(standaloneSquad(project, {
      ...complete, domain_state: 'partial', coverage: { ...complete.coverage, omission_reasons: ['provider read cut short'] },
    })).toMatchObject({ actors: [], coverage: { actors: 'partial', reasons: expect.arrayContaining(['provider read cut short']) } });
    expect(standaloneSquad(project, { ...complete, payload: { ...empty, available: false } })).toBeNull();
  });
});
