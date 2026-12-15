import { describe, expect, it } from 'vitest';
import { absenceVerdict } from './absence.ts';
import { ExplorerSourceProgressV1Schema } from '../../contracts/generated.ts';

/**
 * Coverage fields a source may report. Defaults describe a source that examined
 * its whole denominator and accounted for every unit, the only shape that may
 * earn a confirmed absence.
 */
function coverage(over: Record<string, unknown> = {}) {
  return {
    completeness: 'complete',
    eligible: 5,
    examined: 5,
    matched: 0,
    excluded: 0,
    omitted: 0,
    unknown: 0,
    denominator: 5,
    unit: 'symbols',
    omission_reasons: [],
    ...over,
  };
}

const SOURCE_LABELS = {
  code_graph: 'Code graph',
  sessions: 'Sessions',
  knowledge: 'Knowledge',
} as const;

function source(id: keyof typeof SOURCE_LABELS, over: Record<string, unknown> = {}) {
  return {
    source_id: id,
    source_label: SOURCE_LABELS[id],
        outcome: 'ready',
    completed_units: 0,
    total_units: 5,
    coverage: coverage(),
    freshness: 'unknown',
    watermark: null,
    error_code: null,
    message: null,
    page: { offset: 0, limit: 50, total: 0, next_offset: null, rows: [], metadata: {} },
    ...over,
  };
}

/** Parsed through the real schema, so a fixture that the contract would reject
 * cannot quietly prove anything here. */
function run(sources: unknown[], finality: 'complete' | 'partial' = 'complete') {
  return {
    query: 'missing',
    elapsed_micros: 1,
    state: finality === 'complete' ? 'completed' as const : 'partial' as const,
    sources: sources.map((item) => ExplorerSourceProgressV1Schema.parse(item)),
  };
}

describe('absenceVerdict', () => {
  it('confirms absence when every source examined its full denominator', () => {
    const verdict = absenceVerdict(
      run([source('code_graph'), source('sessions'), source('knowledge')]),
    );
    expect(verdict.confirmed).toBe(true);
    expect(verdict.quality).toBe('measured');
  });

  it('blocks absence when a source answered with omitted records', () => {
    const verdict = absenceVerdict(
      run([
        source('code_graph'),
        source('sessions', {
          outcome: 'partial',
          error_code: 'lcm_temporal_read_incomplete',
        }),
        source('knowledge'),
      ]),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'Sessions answered with omitted records',
    );
  });

  it('confirms absence for a genuinely empty index, where there is nothing to examine', () => {
    // Denominator zero is legitimately complete: refusing it would leave an
    // empty index permanently unable to report itself as empty.
    const empty = coverage({ eligible: 0, examined: 0, denominator: 0, matched: 0 });
    const verdict = absenceVerdict(
      run([
        source('code_graph', { coverage: empty }),
        source('sessions', { coverage: empty }),
        source('knowledge', { coverage: empty }),
      ]),
    );
    expect(verdict.confirmed).toBe(true);
  });

  // ---------------------------------------------------------------- regressions

  it('REGRESSION: refuses absence when every unit a source counted is unknown', () => {
    // `completeness: 'complete'` with a real denominator was the whole gate, so
    // this shape used to earn "completed with known coverage" while the source
    // itself said it knew the status of nothing.
    const verdict = absenceVerdict(
      run([
        source('code_graph'),
        source('sessions'),
        source('knowledge', {
          coverage: coverage({
            unknown: 5,
            matched: 0,
            unit: 'facts',
            omission_reasons: ['every unit resolved to unknown status'],
          }),
        }),
      ]),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'Knowledge could not determine the status of any of its 5 facts',
    );
  });

  it('REGRESSION: refuses absence when a source examined none of its units', () => {
    const verdict = absenceVerdict(
      run([
        source('code_graph', {
          coverage: coverage({
            eligible: 400,
            examined: 0,
            omitted: 400,
            denominator: 400,
            omission_reasons: ['result cap reached before any unit was examined'],
          }),
        }),
        source('sessions'),
        source('knowledge'),
      ]),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'Code graph examined none of its 400 symbols',
    );
  });

  it('names a partial accounting distinctly from examining nothing', () => {
    const verdict = absenceVerdict(
      run([
        source('code_graph', { coverage: coverage({ examined: 3, unknown: 1, omitted: 1 }) }),
        source('sessions'),
        source('knowledge'),
      ]),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'Code graph left 1 unknown and 1 omitted of its 5 symbols',
    );
  });

  it('refuses a complete claim that does not account for its denominator', () => {
    const verdict = absenceVerdict(
      run([
        source('code_graph', {
          coverage: coverage({ examined: null, unknown: null, omitted: null }),
        }),
        source('sessions'),
        source('knowledge'),
      ]),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'Code graph claims complete coverage without accounting for its 5 symbols',
    );
  });

  it('reports a declared-incomplete source by the completeness it declared', () => {
    const verdict = absenceVerdict(
      run([
        source('code_graph'),
        source('sessions'),
        source('knowledge', {
          total_units: null,
          coverage: coverage({
            completeness: 'unknown',
            eligible: null,
            examined: null,
            omitted: null,
            unknown: null,
            denominator: null,
            unit: 'facts',
          }),
        }),
      ]),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'Knowledge reports unknown coverage',
    );
  });

  it('requires every unit accounted for and no matches before confirming absence', () => {
    for (const patch of [{ examined: 4 }, { matched: 1 }, { matched: null }]) {
      expect(absenceVerdict(run([
        source('code_graph', { coverage: coverage(patch) }), source('sessions'), source('knowledge'),
      ])).confirmed).toBe(false);
    }
    expect(absenceVerdict(run([
      source('code_graph', { page: null }), source('sessions'), source('knowledge'),
    ])).confirmed).toBe(false);
  });

  it('refuses absence until the stream completes', () => {
    const verdict = absenceVerdict(
      run([source('code_graph'), source('sessions'), source('knowledge')], 'partial'),
    );
    expect(verdict.confirmed).toBe(false);
    expect(verdict.confirmed === false && verdict.reason).toBe(
      'the stream has not completed with complete coverage',
    );
  });

  it('refuses absence when no stream has answered', () => {
    expect(absenceVerdict(undefined).confirmed).toBe(false);
  });
});
