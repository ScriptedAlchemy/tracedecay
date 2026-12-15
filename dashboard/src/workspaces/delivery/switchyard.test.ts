import { describe, expect, it } from 'vitest';
import { INBOX, OVERVIEW_ALPHA } from '../../test/deliveryFixtures.ts';
import { buildReviewModel } from './ReviewPanels.tsx';
import { matchingEvidence, switchyardTracks, yardView } from './switchyard.ts';

describe('Delivery switchyard', () => {
  it('keeps the PR and both independent flags even when the other row has the same head', () => {
    const [first, other] = switchyardTracks(INBOX, INBOX.pull_requests);
    expect(first?.number).toBe('#42');
    expect(first?.review.reading).toBe('Unresolved');
    expect(first?.checks.reading).toBe('CI failure');
    expect(other?.number).toBe('#43');
    expect(other?.review.reading).toBe('Not served');
    expect(other?.checks.reading).toBe('Not served');
  });

  it('retains incomplete coverage on clear flags and distinguishes denial from missing reads', () => {
    const row = INBOX.pull_requests[0]!;
    const [track] = switchyardTracks(INBOX, [{
      ...row,
      pull_request: { ...row.pull_request, identity: null },
      attention: [
        { ...row.attention[0]!, state: 'denied', coverage: 'denied', evidence: [] },
        { ...row.attention[1]!, state: 'clear', coverage: 'partial', evidence: [] },
      ],
    }]);
    expect(track?.number).toBe('number not served');
    expect(track?.review).toMatchObject({ active: false, reading: 'No flag', coverage: 'partial' });
    expect(track?.checks).toMatchObject({ active: false, gap: true, reading: 'Denied' });
  });

  it('does not turn a project-wide review or another head’s checks into a PR decision', () => {
    const row = INBOX.pull_requests[0]!;
    const model = buildReviewModel(OVERVIEW_ALPHA, row, null);
    const own = matchingEvidence(model, row);
    expect(own.threads[0]?.latest.review_state).toBe('changes_requested');
    expect(own.checks[0]?.check.id).toBe('check.integration');
    const sameHead = matchingEvidence(model, INBOX.pull_requests[1]!);
    expect(sameHead.threads).toHaveLength(0);
    expect(sameHead.checks).toEqual(own.checks);
    expect(matchingEvidence(model, INBOX.pull_requests[2]!)).toEqual({ threads: [], checks: [] });
    expect(matchingEvidence(model, { ...row, repository_id: 'other' }).threads).toHaveLength(0);
  });

  it('reflows by the available canvas and leaves empty space unpopulated', () => {
    expect(yardView(320, 420, 5, false)).toEqual({ portrait: true, slots: 1 });
    expect(yardView(1170, 500, 5, false).slots).toBe(4);
    expect(yardView(775, 500, 5, true).slots).toBe(2);
    expect(yardView(1170, 700, 0, false).slots).toBe(0);
    expect(switchyardTracks(INBOX, [])).toEqual([]);
  });
});
