import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScope } from '../../data/scope/store.ts';
import { ObservatoryPage } from './ObservatoryPage.tsx';

const NOW_MICROS = 1_753_003_600_000_000;

/**
 * The accounting views share two source reads. This fixture deliberately
 * gives the record-count source a partial window: a missing family is
 * censored by that cap, while a reported four-record family is withheld by the
 * local suppression floor. Those are distinct states and neither is zero.
 */
beforeEach(() => {
  useScope.getState().selectAllProjects();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === '/api/observatory') return response(envelope(observatoryModel()));
      if (url.pathname === '/api/plugins/analytics/diagnostics') {
        return response(envelope(diagnosticsModel()));
      }
      return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
    }),
  );
});

afterEach(() => {
  useScope.getState().selectAllProjects();
  vi.unstubAllGlobals();
});

describe('the mounted Observatory accounting surface', () => {
  it('mounts the adoption views on one diagnostics snapshot and keeps a suppressed family distinct', async () => {
    renderObservatory('adoption');

    // The inspector titles the selected source and the exact evidence titles
    // its own section, so the source name is a heading in both landmarks.
    for (const heading of ['Adoption coverage', 'Adoption outcomes']) {
      expect((await screen.findAllByRole('heading', { name: heading })).length).toBeGreaterThan(0);
    }

    // The overview summaries, both adoption ledgers, and the retrieval summary
    // all bind to one diagnostics snapshot. Separate panel-local query keys
    // would issue several calls and could put ledgers under different
    // watermarks.
    const diagnosticsCalls = vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => new URL(String(input), 'http://localhost').pathname === '/api/plugins/analytics/diagnostics');
    expect(diagnosticsCalls).toHaveLength(1);

    // The observability metric is absent, so its status is unknown even though
    // the separate diagnostics record window is partial.
    const coverageWindow = await screen.findByLabelText('Window truthfulness');
    expect(coverageWindow.getAttribute('data-coverage-window')).toBe('missing');
    expect(coverageWindow.querySelector('[data-state]')?.getAttribute('data-state')).toBe('unknown');
    expect(coverageWindow.textContent).toContain('partial · bounded at 10,000 rows');

    const denominator = await screen.findByLabelText('Denominator failures');
    expect(denominator.getAttribute('data-coverage-failures')).toBe('0');
    expect(denominator.querySelector('[data-state]')?.getAttribute('data-state')).toBe('unknown');
    expect(denominator.textContent).toContain('empty audit is unknown');

    const suppressed = document.querySelector(
      '[data-family-ledger="adoption"] [data-family="adoption.eligibility_observed.v1"]',
    );
    expect(suppressed?.getAttribute('data-family-state')).toBe('redacted');
    expect(suppressed?.textContent).toContain('fewer than 5 units observed');
    expect(suppressed?.textContent).not.toContain('4 records observed');
  });

  it('shows retained Git and delivery observations without retired Work producers', async () => {
    renderObservatory('adoption');
    const ledger = await screen.findByLabelText('canonical family coverage record counts');
    await waitFor(() => {
      const drift = ledger.querySelector('[data-family="git.stack_drift.observed.v1"]');
      expect(drift).not.toBeNull();
      expect(drift?.textContent).toContain('12');
      expect(drift?.getAttribute('data-family-state')).toBe('ready');
    });
    expect(ledger.querySelector('[data-family="git.integration.transition.observed.v1"]')?.getAttribute('data-family-state')).toBe('partial');
    expect(ledger.querySelector('[data-family="work.delivery_fanout.observed.v1"]')).not.toBeNull();
    expect(ledger.textContent).not.toContain('execution topology');
    expect(ledger.textContent).not.toContain('conflict prediction');
    expect(ledger.textContent).not.toContain('work rerun');
  });

  it('keeps a capped retrieval family distinct from a silent one', async () => {
    renderObservatory('retrieval');

    expect((await screen.findAllByRole('heading', { name: 'Retrieval quality' })).length).toBeGreaterThan(0);
    const censored = await waitFor(() => {
      const row = document.querySelector(
        '[data-family-ledger="retrieval"] [data-family="retrieval.query.completed.v1"]',
      );
      expect(row).toBeTruthy();
      return row;
    });
    expect(censored?.getAttribute('data-family-state')).toBe('partial');
    expect(censored?.textContent).toContain('cannot tell a family that produced nothing');
    expect(censored?.querySelector('[data-cell="numeric"]')?.textContent).toBe('—');
  });
});

function renderObservatory(inspect: 'adoption' | 'retrieval') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  // The accounting ledgers are the exact evidence of their source, so the page
  // opens with that source selected.
  return render(
    <MemoryRouter initialEntries={[`/observatory?inspect=${inspect}`]}>
      <QueryClientProvider client={client}>
        <ObservatoryPage />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function observatoryModel(metrics: unknown[] = []) {
  return {
    authorized_scope_ref: 'project.tracedecay',
    current: true,
    horizon: { since_micros: 0, until_micros: NOW_MICROS },
    metrics,
    observed_at_micros: NOW_MICROS,
    watermark: 'analytics:4821',
    analytics_mode: analyticsMode(),
    comparison: comparison(),
    rejected_arguments: {
      coverage: unknownCoverage(),
      projector_revision: 'observatory-rejected-argument-projector.v1',
      watermark: 'analytics:4821',
      eligible_attempts: null,
      rejected_total: null,
      rejection_rate: null,
      redacted_name_count: 0,
      groups: [],
      unavailable_reason: 'rejected_argument_observations_not_recorded',
    },
  };
}

function analyticsMode() {
  return { current: null, transition_watermark: null, coverage: unknownCoverage(), unavailable_reason: 'not_observed' };
}

function comparison() {
  return {
    baseline_build: null, candidate_build: null, workload: null, corpus: null,
    environment: null, oracle: null, configuration: null, platform: null,
    rollback_profile: null, eligible_outcomes: null, paired_outcomes: null,
    regression_observed: null, disposition: 'insufficient_evidence',
    coverage: unknownCoverage(), unavailable_reason: 'not_observed',
  };
}

function unknownCoverage() {
  return { eligible: null, observed: 0, completed: 0, censored: 0, unknown: 1, excluded: 0, state: 'unknown' };
}

function diagnosticsModel() {
  return {
    available: true,
    by_event_kind: [
      { event_kind: 'adoption.eligibility_observed.v1', count: 4 },
      { event_kind: 'git.stack_drift.observed.v1', count: 12 },
    ],
    by_hook: [],
    by_mcp_tool: [],
    by_outcome: [],
    by_prompt_category: [],
    by_tool: [],
    by_tool_category: [],
    event_count: 16,
    events_per_hour: null,
    hint_efficacy: {
      available: false,
      by_category: [],
      source: 'analytics_events',
      totals: { acted: 0, emitted: 0, ignored: 0, unresolved: 0 },
    },
    hook_call_count: 0,
    hook_readiness: null,
    hook_sources: [],
    hook_window: {
      newest_ts_unix_ms: null,
      oldest_ts_unix_ms: null,
      rows_included: 16,
      rows_scanned: 10_000,
      total_rows_known: false,
      truncated: true,
      window_rows: 10_000,
    },
    mcp_tool_call_count: 0,
    message_count: 0,
    // A measured zero-message store cannot denominate a rate, so the daemon
    // serves nulls here rather than 0.0.
    ratios: {
      events_per_message: null,
      hook_calls_per_message: null,
      mcp_tool_calls_per_message: null,
      tool_calls_per_message: null,
    },
    recent_events: [],
    recent_hooks: [],
    source: 'analytics_events',
    tool_call_count: 0,
    tracedecay_call_count: 0,
  };
}

function envelope(payload: unknown, completeness: 'complete' | 'partial' = 'partial') {
  return {
    schema_revision: 1,
    scope: { project_id: 'tracedecay', storage_mode: 'project', store_root: '/store' },
    version: { entity_version: null, graph_version: null },
    time: { valid_time_micros: null, observation_time_micros: NOW_MICROS },
    source_watermark: { source: 'analytics', watermark: 'analytics:4821' },
    authorization: { outcome: 'authorized' },
    coverage: {
      completeness,
      eligible: 10_000,
      examined: 4,
      matched: null,
      excluded: null,
      omitted: 9_996,
      unknown: null,
      denominator: 10_000,
      unit: 'analytics_events',
      omission_reasons: ['diagnostics window capped at 10,000 rows'],
    },
    freshness: { state: 'fresh', observed_at_micros: NOW_MICROS, watermark: 'analytics:4821' },
    domain_state: completeness === 'complete' ? 'ready' : 'partial',
    legal_actions: [{ kind: 'refresh', operation: 'use-case.dashboard.observatory.refresh' }],
    payload,
  };
}

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
