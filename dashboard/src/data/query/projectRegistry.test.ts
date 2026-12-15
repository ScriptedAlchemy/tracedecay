/**
 * The registry key authority, and the invalidation that has to reach it.
 *
 * The defect these guard is silent and has no visible symptom until it matters:
 * four surfaces read the project registry, each had its own query key, and the
 * SSE `project_registry_changed` handler named exactly one of them. The scope
 * bar's key was not the one, and the scope bar has no poll, so a project rename
 * or an active-project switch left it holding the pre-change answer for the rest
 * of the session, and it is the read that decides whether write controls are
 * offered.
 *
 * So the assertions here are about reachability rather than shape: every key a
 * registry reader uses must be one the invalidation matches.
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { targetedInvalidationKeys } from '../sse/useEvents.tsx';
import type { SseBatch } from '../sse/types.ts';
import {
  PROJECT_NOT_FOUND,
  projectRegistryEntryKey,
  projectRegistryListKey,
  fetchProjectEntry,
  fetchProjectRegistry,
  registryAnnotation,
  registryReading,
  type ProjectRegistryResult,
} from './projectRegistry.ts';
import {
  ProjectContextPayloadV1Schema,
  type DashboardEnvelopeV1,
  type ProjectContextPayloadV1,
} from '../../contracts/generated.ts';
import { resolveFixture } from '../../../stories/fixtures/data.ts';
import { fixtureEnvelope } from '../../test/fixtureEnvelope.ts';
import { responseWithBodyPendingUntilAbort } from '../../test/pendingBody.ts';
import { READ_ONLY_SCOPE_STATUS } from '../scope/store.ts';

function registryBatch(): SseBatch {
  return {
    events: [{ payload: { family: 'project_registry_changed' } }],
  } as unknown as SseBatch;
}

describe('project registry query keys', () => {
  it('keeps the listing and each project entry in their own cache slots', () => {
    const client = new QueryClient();
    const slots = [
      [[...projectRegistryListKey, 'unscoped'], 'listing'],
      [[...projectRegistryEntryKey('list'), 'unscoped'], 'entry named list'],
      [[...projectRegistryEntryKey('proj_a'), 'unscoped'], 'entry a'],
      [[...projectRegistryEntryKey('proj_b'), 'unscoped'], 'entry b'],
    ] as const;
    for (const [key, value] of slots) client.setQueryData(key, value);

    expect(slots.map(([key]) => client.getQueryData(key))).toEqual([
      'listing',
      'entry named list',
      'entry a',
      'entry b',
    ]);
  });

  /**
   * The same claim, made against React Query itself rather than against the
   * model of it above. `matches` is this file's reading of prefix matching, and
   * a wrong reading would let both tests pass while the client invalidated
   * nothing, so one test holds real cache entries and checks they were really
   * marked stale.
   */
  it('marks both the listing and each entry stale in a real client', async () => {
    const client = new QueryClient();
    const listing = [...projectRegistryListKey, 'unscoped'];
    const entryA = [...projectRegistryEntryKey('proj_a'), 'unscoped'];
    const entryB = [...projectRegistryEntryKey('proj_b'), 'unscoped'];
    const unrelated = ['doctor', 'report', 'project:proj_a'];
    for (const key of [listing, entryA, entryB, unrelated]) {
      client.setQueryData(key, { outcome: 'ok', data: {} });
    }
    expect(client.getQueryState(listing)?.isInvalidated).toBe(false);

    for (const key of targetedInvalidationKeys(registryBatch())) {
      await client.invalidateQueries({ queryKey: key });
    }

    expect(client.getQueryState(listing)?.isInvalidated).toBe(true);
    expect(client.getQueryState(entryA)?.isInvalidated).toBe(true);
    expect(client.getQueryState(entryB)?.isInvalidated).toBe(true);
    // And no wider than the registry: a rename must not discard the app.
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false);
  });

});

function fixturePayload(pathname: string): Record<string, unknown> {
  const fixture = resolveFixture(pathname) as Record<string, unknown>;
  return (fixture.payload ?? fixture) as Record<string, unknown>;
}

describe('fetchProjectRegistry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([['200', 200]])('maps a typed %s not_found envelope to an absent project', async (_label, status) => {
    const payload = context({
      status: PROJECT_NOT_FOUND,
      error: 'no project registered with id proj_ghost',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(fixtureEnvelope(payload)), { status })),
    );

    const result = await fetchProjectRegistry('/api/projects/proj_ghost', ProjectContextPayloadV1Schema);

    expect(result.outcome).toBe('envelope');
    expect(registryReading(result)).toEqual({
      state: 'absent',
      reason: 'no project registered with id proj_ghost',
    });
  });

  it.each([['200', 200]])('keeps a typed %s unavailable registry envelope distinct from an absent project', async (_label, status) => {
    const payload = context({
      status: 'registry_unavailable',
      error: 'registry database could not be opened',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(fixtureEnvelope(payload)), { status })),
    );

    const result = await fetchProjectRegistry('/api/projects/proj_ghost', ProjectContextPayloadV1Schema);

    expect(result.outcome).toBe('envelope');
    expect(registryReading(result)).toEqual({ state: 'unknown' });
    expect(registryAnnotation(result)).toBe(
      'registry unavailable · registry database could not be opened',
    );
  });

  it('keeps the typed write refusal ahead of generic envelope handling', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: READ_ONLY_SCOPE_STATUS,
            detail: 'project is read-only outside the active scope',
            project_id: 'proj_ghost',
          }),
          { status: 405 },
        ),
      ),
    );

    await expect(
      fetchProjectRegistry('/api/projects/proj_ghost', ProjectContextPayloadV1Schema, {
        method: 'POST',
      }),
    ).resolves.toEqual({
      outcome: 'transport',
      state: 'locked',
      detail: 'project is read-only outside the active scope',
    });
  });

  it('rejects a bare registry payload instead of treating it as an envelope', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(fixturePayload('/api/projects/proj_b')), { status: 200 })),
    );

    await expect(
      fetchProjectRegistry('/api/projects/proj_b', ProjectContextPayloadV1Schema),
    ).resolves.toEqual({ outcome: 'transport', state: 'unsupported_schema' });
  });

  it.each([200, 405])(
    'preserves an abort that lands while a %i body is still being read',
    async (status) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) =>
          responseWithBodyPendingUntilAbort(status, init?.signal),
        ),
      );
      const controller = new AbortController();
      const pending = fetchProjectRegistry('/api/projects', ProjectContextPayloadV1Schema, {
        signal: controller.signal,
      });
      controller.abort();
      await expect(pending).rejects.toThrow(/abort/i);
    },
  );
});

function context(overrides: Partial<ProjectContextPayloadV1>): ProjectContextPayloadV1 {
  return {
    status: 'ok',
    is_active: false,
    project: null,
    aliases: [],
    ...overrides,
  } as ProjectContextPayloadV1;
}

function project(label: string) {
  return {
    canonical_root: '/repo',
    created_at: 1,
    default_branch: 'main',
    head_branch: 'main',
    display_root: '/repo',
    git_common_dir: null,
    label,
    last_seen_at: 2,
    project_id: 'proj_a',
    project_root: '/repo',
  };
}

function registryEnvelope(
  payload: ProjectContextPayloadV1,
): ProjectRegistryResult<ProjectContextPayloadV1> {
  return {
    outcome: 'envelope',
    envelope: { payload } as DashboardEnvelopeV1<ProjectContextPayloadV1>,
  };
}

describe('fetchProjectEntry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function liveEntry(payload = context({ project: project('Canonical') })) {
    const envelope = fixtureEnvelope(payload);
    return {
      ...envelope,
      scope: { project_id: 'proj_active', storage_mode: 'managed', store_root: '/store' },
      freshness: { observed_at_micros: 1, state: 'fresh', watermark: null },
      coverage: {
        completeness: 'complete', denominator: 1, eligible: 1, examined: 1,
        excluded: 0, matched: 1, omission_reasons: [], omitted: 0, unit: 'projects', unknown: 0,
      },
      authorization: { outcome: 'authorized' },
    };
  }

  function respond(body: unknown, status = 200) {
    const fetch = vi.fn(async () => Response.json(body, { status }));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  it('looks up the exact destination without using the HTTP cache', async () => {
    const fetch = respond(liveEntry(context({
      project: { ...project('Canonical'), project_id: 'group/checkout' },
    })));
    const { signal } = new AbortController();

    expect(registryReading(await fetchProjectEntry('group/checkout', signal))).toEqual({
      state: 'measured', label: 'Canonical', isActive: false,
    });
    expect(fetch).toHaveBeenCalledWith('/api/projects/group%2Fcheckout',
      expect.objectContaining({ cache: 'no-store', signal }));
  });

  it('does a new read when an eligible destination is withdrawn', async () => {
    const fetch = respond(liveEntry());
    expect(registryReading(await fetchProjectEntry('proj_a')).state).toBe('measured');

    fetch.mockImplementationOnce(async () => Response.json(
      { ...liveEntry(context({ status: PROJECT_NOT_FOUND, is_active: null })),
        domain_state: 'complete_zero_findings' },
    ));
    expect(registryReading(await fetchProjectEntry('proj_a'))).toEqual({
      state: 'absent', reason: null,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('recognizes the active destination when the responder scope agrees', async () => {
    respond(liveEntry(context({
      is_active: true, project: { ...project('Current'), project_id: 'proj_active' },
    })));

    expect(registryReading(await fetchProjectEntry('proj_active'))).toEqual({
      state: 'measured', label: 'Current', isActive: true,
    });
  });

  it.each([401, 403])('refuses a payload carried by HTTP %i', async (status) => {
    respond(liveEntry(), status);
    const result = await fetchProjectEntry('proj_a');

    expect(result).toEqual({ outcome: 'transport', state: status === 401 ? 'unauthorized' : 'denied' });
    expect(registryReading(result)).toEqual({ state: 'unknown' });
  });

  it.each([
    ['denied', () => ({ ...liveEntry(), authorization: { outcome: 'denied' } })],
    ['stale', () => {
      const envelope = liveEntry();
      return { ...envelope, freshness: { ...envelope.freshness, state: 'stale' } };
    }],
    ['partial', () => {
      const envelope = liveEntry();
      return { ...envelope, coverage: { ...envelope.coverage, completeness: 'partial' } };
    }],
    ['conflicting', () => liveEntry(context({ is_active: true, project: project('Canonical') }))],
    ['conflicting', () => liveEntry(context({
      project: { ...project('Canonical'), project_id: 'proj_other' },
    }))],
    ['conflicting', () => liveEntry(context({ project: null }))],
  ] as const)('refuses an entry whose authority is %s', async (state, body) => {
    respond(body());
    const result = await fetchProjectEntry('proj_a');

    expect(result).toEqual({ outcome: 'transport', state });
    expect(registryReading(result)).toEqual({ state: 'unknown' });
  });

  it('discards an entry that finishes decoding after cancellation', async () => {
    const controller = new AbortController();
    const response = Response.json(liveEntry());
    vi.spyOn(response, 'json').mockImplementationOnce(async () => {
      controller.abort();
      return liveEntry();
    });
    vi.stubGlobal('fetch', vi.fn(async () => response));

    await expect(fetchProjectEntry('proj_a', controller.signal)).rejects.toThrow(/abort/i);
  });
});

describe('registryReading', () => {
  it('measures a not-active answer as a real reading', () => {
    expect(
      registryReading(
        registryEnvelope(context({ is_active: false, project: project('Canonical') })),
      ),
    ).toEqual({ state: 'measured', label: 'Canonical', isActive: false });
  });

  it('carries a null through rather than reading it as a no', () => {
    expect(
      registryReading(registryEnvelope(context({ is_active: null, project: null }))),
    ).toEqual({ state: 'measured', label: null, isActive: null });
  });

  it('treats a non-ok status as no reading at all', () => {
    expect(
      registryReading(registryEnvelope(context({ status: 'missing_registry' }))),
    ).toEqual({ state: 'unknown' });
  });

  it.each([
    ['offline', { outcome: 'transport' as const, state: 'offline' as const }],
    ['unauthorized', { outcome: 'transport' as const, state: 'unauthorized' as const }],
    ['denied', { outcome: 'transport' as const, state: 'denied' as const }],
    ['error', { outcome: 'transport' as const, state: 'error' as const, detail: 'HTTP 500' }],
    [
      'unsupported_schema',
      { outcome: 'transport' as const, state: 'unsupported_schema' as const },
    ],
  ])('reports %s as unknown', (_name, result) => {
    expect(registryReading(result)).toEqual({ state: 'unknown' });
  });

  it('measures not_found as the registry holding no such project', () => {
    expect(
      registryReading(
        registryEnvelope(
          context({
            status: 'not_found',
            error: 'no project registered with id proj_ghost',
          }),
        ),
      ),
    ).toEqual({ state: 'absent', reason: 'no project registered with id proj_ghost' });
  });

  it.each(['missing_registry', 'registry_unavailable'])(
    'reports %s as unknown, not as an absent project',
    (status) => {
      expect(
        registryReading(
          registryEnvelope(
            context({
              status,
              error: 'registry database could not be opened',
            }),
          ),
        ),
      ).toEqual({ state: 'unknown' });
    },
  );

});

describe('registryAnnotation', () => {
  it('marks a name the answer did not confirm', () => {
    expect(registryAnnotation(registryEnvelope(context({ project: null })))).toBe('unconfirmed');
  });

  it('says the read is still in flight rather than presenting the name as settled', () => {
    expect(registryAnnotation(undefined)).toBe('resolving');
  });

  it('names the transport state, and still says the name is unconfirmed', () => {
    expect(registryAnnotation({ outcome: 'transport', state: 'offline' })).toBe('registry offline');
    expect(registryAnnotation({ outcome: 'transport', state: 'error', detail: 'HTTP 500' })).toContain(
      'unconfirmed',
    );
  });

  it("repeats the registry's own sentence rather than restating the status code", () => {
    expect(
      registryAnnotation(
        registryEnvelope(
          context({
            status: 'not_found',
            error: 'no project registered with id proj_ghost',
          }),
        ),
      ),
    ).toBe('not in registry · no project registered with id proj_ghost');

    expect(
      registryAnnotation(
        registryEnvelope(
          context({
            status: 'missing_registry',
            error: 'no registry at /home/x/.tracedecay/registry.db',
          }),
        ),
      ),
    ).toBe('registry unavailable · no registry at /home/x/.tracedecay/registry.db');
  });

  it('still names the state when the payload sent no sentence', () => {
    expect(
      registryAnnotation(registryEnvelope(context({ status: 'registry_unavailable' }))),
    ).toBe('registry unavailable');
  });
});
