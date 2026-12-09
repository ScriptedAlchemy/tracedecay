import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { EffectReceipt } from '../contracts/generated.ts';
import {
  applicationProblem,
  applicationSuccess,
  FIXTURE_SCOPE,
} from '../test/applicationEnvelope.ts';
import { responseWithBodyPendingUntilAbort } from '../test/pendingBody.ts';
import {
  applicationResultInvalidatesReads,
  callApplication,
  type ApplicationRoute,
  type ApplicationResult,
} from './applicationApi.ts';

const ROUTE = {
  operation: 'operation.application.feedback_proximity',
  path: '/api/feedback/proximity',
  request: z.object({ observed_at: z.number() }),
  response: z.object({ state: z.string() }),
} as const satisfies ApplicationRoute<unknown, unknown>;

const REQUEST = { observed_at: 1 };
const PAYLOAD = { state: 'complete' };

function stub(status: number, body: unknown, options: { invalidJson?: boolean } = {}): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(options.invalidJson === true ? '<html/>' : JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
}

function call(): Promise<ApplicationResult<{ state: string }>> {
  return callApplication(ROUTE, REQUEST, '/api/feedback/proximity');
}

const COMMITTED_RECEIPT: EffectReceipt = {
  actor: 'actor.fixture',
  catalog_digest: 'sha256:catalog',
  committed_state: 'sha256:committed',
  configuration_digest: 'sha256:configuration',
  effect_class: 'administrative',
  expected_state: 'sha256:expected',
  external_proof: null,
  idempotency_key: 'idempotency.fixture',
  input_digest: 'sha256:input',
  operation: 'operation.application.feedback_proximity',
  outcome: 'partial',
  policy_digest: 'sha256:policy',
  privacy_digest: 'sha256:privacy',
  request_id: 'request.fixture',
  scope: FIXTURE_SCOPE,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('callApplication success envelopes', () => {
  it('returns the decoded payload with the resolved scope', async () => {
    stub(200, applicationSuccess(ROUTE.operation, PAYLOAD));
    expect(await call()).toEqual({ outcome: 'value', value: PAYLOAD, scope: FIXTURE_SCOPE });
  });

  it('refuses an envelope that does not answer the route operation', async () => {
    stub(200, applicationSuccess('operation.application.fact_store_get', PAYLOAD));
    expect(await call()).toMatchObject({
      outcome: 'refused',
      state: 'unsupported_schema',
      detail: `the response envelope does not answer ${ROUTE.operation}`,
    });
  });

  it('refuses a payload the route schema does not describe', async () => {
    stub(200, applicationSuccess(ROUTE.operation, { unexpected: true }));
    expect(await call()).toMatchObject({
      outcome: 'refused',
      state: 'unsupported_schema',
      detail: `the payload does not satisfy ${ROUTE.operation}`,
    });
  });

  it('maps a null payload with a timed-out termination to the timed-out state', async () => {
    const envelope = applicationSuccess(ROUTE.operation, null);
    const outcome = envelope.value.outcome as { value: { execution: Record<string, unknown> } };
    outcome.value.execution = {
      ...outcome.value.execution,
      termination: 'timed_out',
      cancellation: { stage: 'before_read', observed_at: 2 },
    };
    stub(200, envelope);
    const result = await call();
    expect(result).toMatchObject({ outcome: 'refused', state: 'timed_out', termination: 'timed_out' });
    expect(applicationResultInvalidatesReads(result)).toBe(true);
  });

  it('reports a non-JSON body as an unsupported schema refusal', async () => {
    stub(200, null, { invalidJson: true });
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'unsupported_schema' });
  });
});

describe('callApplication problem envelopes', () => {
  it('maps stale and conflict problems to their dashboard states', async () => {
    stub(409, applicationProblem('stale', { binding: ROUTE.operation }));
    const stale = await call();
    stub(409, applicationProblem('conflict', { binding: ROUTE.operation }));
    const conflict = await call();
    expect(stale).toMatchObject({
      outcome: 'refused',
      state: 'stale',
      detail: 'fixture stale problem',
      problem: { kind: 'stale', retry: 'after_revalidate' },
    });
    expect(conflict).toMatchObject({ outcome: 'refused', state: 'conflicting' });
  });

  it('carries a committed receipt and invalidates reads after a partial effect', async () => {
    stub(
      409,
      applicationProblem('partial_effect', {
        binding: ROUTE.operation,
        problem: { committed_receipt: COMMITTED_RECEIPT, terminality: 'admitted_terminal' },
      }),
    );
    const result = await call();
    expect(result).toMatchObject({
      outcome: 'refused',
      state: 'partial',
      problem: { committed_receipt: COMMITTED_RECEIPT },
    });
    expect(applicationResultInvalidatesReads(result)).toBe(true);
  });

  it('reads a concealed denial with no binding as denied', async () => {
    stub(404, applicationProblem('not_found_or_not_authorized'));
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'denied' });
  });

  it('refuses a concealed denial that names another binding', async () => {
    stub(404, applicationProblem('not_found_or_not_authorized', { binding: ROUTE.operation }));
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'unsupported_schema' });
  });

  it('refuses a problem for another route binding', async () => {
    stub(503, applicationProblem('unavailable', { binding: 'operation.application.fact_store_get' }));
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'unsupported_schema' });
  });

  it('classifies 401 and 403 gateway responses', async () => {
    stub(401, applicationProblem('unavailable'));
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'unauthorized' });
    stub(403, applicationProblem('unavailable'));
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'denied' });
  });

  it('reports a read-only project scope as locked with the gateway reason', async () => {
    stub(405, {
      status: 'read_only_project',
      detail: 'project-scoped dashboard APIs are read-only for non-active projects',
      project_id: 'project.other',
    });
    expect(await call()).toEqual({
      outcome: 'refused',
      state: 'locked',
      detail: 'project-scoped dashboard APIs are read-only for non-active projects',
    });
  });

  it('reports an unreachable daemon as offline', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network');
      }),
    );
    expect(await call()).toMatchObject({ outcome: 'refused', state: 'offline' });
  });
});

describe('callApplication requests and cancellation', () => {
  it('refuses an invalid request without reaching the daemon', async () => {
    const sent = vi.fn();
    vi.stubGlobal('fetch', sent);
    const result = await callApplication(ROUTE, { observed_at: 'not-a-number' } as never, ROUTE.path);
    expect(result).toMatchObject({ outcome: 'refused', state: 'error' });
    expect(sent).not.toHaveBeenCalled();
  });

  it('POSTs the encoded request to the given gateway URL', async () => {
    const sent = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
      async () =>
        new Response(JSON.stringify(applicationSuccess(ROUTE.operation, PAYLOAD)), { status: 200 }),
    );
    vi.stubGlobal('fetch', sent);
    await callApplication(ROUTE, REQUEST, '/api/projects/p/feedback/proximity');
    expect(sent).toHaveBeenCalledWith(
      '/api/projects/p/feedback/proximity',
      expect.objectContaining({ method: 'POST' }),
    );
    const [, init] = sent.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual(REQUEST);
  });

  it('rejects when the caller aborts before the response', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        controller.abort();
        throw init?.signal?.reason;
      }),
    );
    await expect(
      callApplication(ROUTE, REQUEST, ROUTE.path, controller.signal),
    ).rejects.toBe(controller.signal.reason);
  });

  it('rejects when the caller aborts while the body is read', async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) =>
        responseWithBodyPendingUntilAbort(200, init?.signal),
      ),
    );
    const pending = callApplication(ROUTE, REQUEST, ROUTE.path, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });
});

describe('applicationResultInvalidatesReads', () => {
  it('invalidates after a value, a termination, or a revalidation directive', async () => {
    stub(200, applicationSuccess(ROUTE.operation, PAYLOAD));
    expect(applicationResultInvalidatesReads(await call())).toBe(true);
    stub(409, applicationProblem('conflict', { binding: ROUTE.operation }));
    expect(applicationResultInvalidatesReads(await call())).toBe(true);
    stub(404, applicationProblem('not_found_or_not_authorized'));
    expect(applicationResultInvalidatesReads(await call())).toBe(false);
    stub(405, { status: 'read_only_project', detail: 'read-only', project_id: 'p' });
    expect(applicationResultInvalidatesReads(await call())).toBe(false);
  });
});
