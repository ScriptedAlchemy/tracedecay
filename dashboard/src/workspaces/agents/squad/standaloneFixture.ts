const nowMs = Number(globalThis.process?.env?.['TD_FIXTURE_NOW_MS']) || Date.now();
const nowMicros = nowMs * 1000;

/** DashboardEnvelopeV1 wrapper matching the daemon's subagent-tree response. */
function envelope<T>(payload: T): Record<string, unknown> {
  return {
    schema_revision: 1,
    scope: {
      project_id: 'tracedecay',
      storage_mode: 'project',
      store_root: '/fast/projects/tracedecay/.tracedecay',
    },
    version: { entity_version: 'v-42', graph_version: 'g-42' },
    time: { valid_time_micros: nowMicros, observation_time_micros: nowMicros },
    source_watermark: { source: 'daemon', watermark: 'wm-42' },
    authorization: { outcome: 'authorized' },
    coverage: {
      completeness: 'complete',
      eligible: 12,
      examined: 12,
      matched: 12,
      excluded: 0,
      omitted: 0,
      unknown: 0,
      denominator: 12,
      unit: 'stores',
      omission_reasons: [],
    },
    freshness: { state: 'fresh', observed_at_micros: nowMicros, watermark: 'wm-42' },
    domain_state: 'ready',
    legal_actions: [{ kind: 'refresh', operation: 'storage.refresh' }],
    payload,
  };
}

/**
 * GET /api/plugins/analytics/subagent-tree (analytics_api::subagent_tree).
 *
 * Pre-order, exactly as the daemon serves it: a two-level Codex tree, a Claude
 * session whose parent was never ingested, and one flat session. The abnormal
 * links are in the fixture on purpose. They are the states the surface has to
 * keep apart, and a fixture holding only clean edges would never exercise them.
 */
function analyticsSubagentTreePayload(): Record<string, unknown> {
  return {
    available: true,
    source: 'sessions',
    error: null,
    nodes: [
      {
        provider: 'codex',
        session_id: 'session.codex.root',
        parent_session_id: null,
        agent: 'Codex',
        title: 'RC dashboard sweep',
        started_at: 1_760_000_000,
        ended_at: 1_760_003_600,
        is_subagent: false,
        parent_tool_use_id: null,
        depth: 0,
        descendants: 2,
        link: 'root',
        usage: {
          usage_events: 64,
          complete: true,
          counters: {
            input_tokens: 182_400,
            output_tokens: 24_310,
            cache_read_tokens: 1_204_800,
            cache_write_tokens: 96_000,
            reasoning_tokens: 8_120,
            total_tokens: 1_515_630,
          },
        },
      },
      {
        provider: 'codex',
        session_id: 'session.codex.child',
        parent_session_id: 'session.codex.root',
        agent: 'Codex',
        title: 'contract regeneration',
        started_at: 1_760_000_600,
        ended_at: 1_760_002_000,
        is_subagent: true,
        parent_tool_use_id: 'toolu_codex_01',
        depth: 1,
        descendants: 1,
        link: 'linked',
        // The provider stopped reporting mid-session: a floor, not a total.
        usage: {
          usage_events: 11,
          complete: false,
          counters: {
            input_tokens: 41_200,
            output_tokens: 6_050,
            cache_read_tokens: 310_000,
            cache_write_tokens: null,
            reasoning_tokens: null,
            total_tokens: 357_250,
          },
        },
      },
      {
        provider: 'codex',
        session_id: 'session.codex.grandchild',
        parent_session_id: 'session.codex.child',
        agent: 'Codex',
        title: null,
        started_at: 1_760_000_900,
        ended_at: null,
        is_subagent: true,
        parent_tool_use_id: 'toolu_codex_02',
        depth: 2,
        descendants: 0,
        link: 'linked',
      },
      {
        provider: 'claude',
        session_id: 'session.claude.orphan',
        parent_session_id: 'session.claude.never-ingested',
        agent: 'Claude',
        title: 'subagent sweep',
        started_at: 1_760_001_000,
        ended_at: 1_760_001_500,
        is_subagent: true,
        parent_tool_use_id: 'toolu_claude_07',
        depth: 0,
        descendants: 0,
        link: 'missing_parent',
        usage: {
          usage_events: 9,
          complete: true,
          counters: {
            input_tokens: 12_900,
            output_tokens: 3_400,
            cache_read_tokens: 88_000,
            cache_write_tokens: 4_100,
            reasoning_tokens: null,
            total_tokens: 108_400,
          },
        },
      },
      {
        provider: 'cursor',
        session_id: 'session.cursor.solo',
        parent_session_id: null,
        agent: 'Cursor',
        title: null,
        started_at: 1_760_002_400,
        ended_at: 1_760_002_500,
        is_subagent: false,
        parent_tool_use_id: null,
        depth: 0,
        descendants: 0,
        link: 'root',
      },
    ],
    sessions_read: 5,
    root_count: 2,
    edge_count: 2,
    max_depth: 2,
    missing_parent_count: 1,
    cycle_count: 0,
    truncated: false,
    // The grandchild and the Cursor session carry no usage row; the child's
    // aggregate is incomplete, so the read as a whole is partial.
    usage_coverage: 'partial',
  };
}

export function subagentTreeFixture(): unknown {
  return envelope(analyticsSubagentTreePayload());
}
