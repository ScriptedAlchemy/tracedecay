import { afterEach, expect, it, vi } from 'vitest';
import { fixtureEnvelope } from '../../test/fixtureEnvelope';
import { reachabilityQuery } from './useReachability';

const scope = { kind: 'project', projectId: 'app', label: 'app', activation: 'active' } as const;
const measurement = {
  graph_generation: 'g1', limitations: ['Partial'],
  candidates: [{ id: 'one', path: 'src/index.ts', name: 'render', line: 5 }], unmounted: [],
};
function read(change: Record<string, unknown> = {}) {
  const base = fixtureEnvelope({ status: 'measured', measurement }, 'partial');
  const response = {
    ...base, scope: { ...base.scope as object, project_id: 'app' },
    version: { graph_version: 'g1', entity_version: null },
    ...change,
  };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(response)));
  return reachabilityQuery(scope, 'g1').queryFn({ signal: new AbortController().signal });
}

afterEach(() => vi.unstubAllGlobals());

it('accepts a partial measurement only for its owning generation and checkout', async () => {
  await expect(read()).resolves.toEqual(measurement);
  expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe('/api/projects/app/plugins/graph/reachability');
  await expect(read({ authorization: { outcome: 'denied' } })).rejects.toThrow(/unavailable/);
  await expect(read({ scope: { ...fixtureEnvelope(null).scope as object, project_id: 'other' } })).rejects.toThrow(/unavailable/);
  await expect(read({ version: { graph_version: 'g2', entity_version: null } })).rejects.toThrow(/index changed/);
  await expect(read({ payload: { status: 'measured', measurement: { ...measurement, graph_generation: 'g2' } } })).rejects.toThrow(/index changed/);
  await expect(read({ freshness: { state: 'stale', watermark: null, observed_at_micros: null } })).rejects.toThrow(/index changed/);
});
