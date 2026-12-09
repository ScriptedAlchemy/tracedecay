import { MeterRow } from '../../ui/instrument.tsx';
import { formatMoment } from '../loom/tracks.ts';
import type { CountRow } from './activity.ts';
import { failedEvents, readOutcomes } from './failure.ts';

/**
 * Failure context from the analytics diagnostics fold.
 *
 * The fold accounts for how the window's events came out (`by_outcome`) and
 * carries a short tape of the latest events with their own outcomes
 * (`recent_events`).
 *
 * An outcome word this build does not recognize is not a success. It is
 * listed as unclassified, so a failure mode the daemon starts reporting under
 * a new name shows up as an unread word rather than as a clean run.
 */
export function AgentFailureContext({
  outcomes,
  recentEvents,
}: {
  outcomes: readonly CountRow[];
  recentEvents: readonly CountRow[];
}) {
  const outcome = readOutcomes(outcomes);
  const tape = failedEvents(recentEvents);

  return (
    <div className="flex min-w-0 flex-col gap-3" data-agent-failure-context="read">
      <section aria-label="Event outcomes" className="flex min-w-0 flex-col gap-1.5">
        <h3 className="td-legend text-text-secondary">Outcomes in the window</h3>
        {outcome.counted === 0 ? (
          <p className="text-2xs leading-relaxed text-text-muted" data-agent-outcomes="none">
            The fold served no outcome accounting for this window, so how its events came out is
            unknown here.
          </p>
        ) : (
          <>
            <p className="text-xs leading-relaxed text-text-primary">
              <span className="td-value">{outcome.failedTotal.toLocaleString()}</span> of{' '}
              <span className="td-value">{outcome.counted.toLocaleString()}</span> accounted
              events came out as a failure
              {outcome.counted > 0
                ? `, ${((outcome.failedTotal / outcome.counted) * 100).toFixed(outcome.failedTotal === 0 ? 0 : 2)}%`
                : ''}
              .
            </p>
            {outcome.failed.map((row) => (
              <MeterRow
                key={row.label}
                label={row.label}
                fraction={outcome.counted > 0 ? row.count / outcome.counted : null}
                value={row.count.toLocaleString()}
              />
            ))}
            {outcome.failed.length === 0 ? (
              <p className="text-2xs leading-relaxed text-text-muted">
                No outcome word in this window is one this build reads as a failure.
              </p>
            ) : null}
            {outcome.unclassified.length > 0 ? (
              <p
                className="text-2xs leading-relaxed text-state-conflicting"
                data-agent-outcomes-unclassified={outcome.unclassified.length}
              >
                {outcome.unclassifiedTotal.toLocaleString()} events came out as{' '}
                {outcome.unclassified.map((row) => row.label).join(', ')}, {' '}
                {outcome.unclassified.length === 1 ? 'a word' : 'words'} this build does not
                classify either way. {outcome.unclassified.length === 1 ? 'It is' : 'They are'}{' '}
                counted in the denominator above and in neither the failures nor the settled
                events, rather than being read as success.
              </p>
            ) : null}
            <p className="text-3xs leading-relaxed text-text-muted">
              Shares are of the {outcome.counted.toLocaleString()} events this accounting
              described, which is not necessarily the whole window, the fold counts the window
              and describes the outcomes separately.
            </p>
          </>
        )}
      </section>

      <section aria-label="Recent failures" className="flex min-w-0 flex-col gap-1.5">
        <h3 className="td-legend text-text-secondary">On the served tape</h3>
        {tape.served === 0 ? (
          <p className="text-2xs leading-relaxed text-text-muted" data-agent-failure-tape="none">
            The fold served no recent events, so there is no tape to read failures off. The
            outcome accounting above is unaffected by this, it is a separate measurement.
          </p>
        ) : tape.events.length === 0 ? (
          <p className="text-2xs leading-relaxed text-text-muted" data-agent-failure-tape="clean">
            None of the {tape.served} events on the served tape failed. This is a reading of
            those {tape.served}, not of the window: the tape is the latest few events and the
            failures counted above are mostly older than it.
          </p>
        ) : (
          <>
            <ol className="flex min-w-0 flex-col" data-agent-failure-tape={tape.events.length}>
              {tape.events.map((event, index) => (
                <li
                  key={`${event.timestamp}-${index}`}
                  className="flex items-baseline gap-2 border-b border-edge-subtle py-1 text-2xs last:border-b-0"
                  data-agent-failure-outcome={event.outcome}
                >
                  <span
                    className="td-value shrink-0 text-3xs text-text-muted"
                    data-cell="numeric"
                  >
                    {formatMoment(event.timestamp)}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-text-primary"
                    title={event.tool || event.kind}
                  >
                    {event.tool || event.kind || 'unnamed event'}
                  </span>
                  <span className="td-legend shrink-0 text-text-primary">{event.outcome}</span>
                </li>
              ))}
            </ol>
            <p className="text-3xs leading-relaxed text-text-muted">
              {tape.events.length} of the {tape.served} events the fold served came out as a
              failure. The tape carries no message, stack or argument, only the tool, the
              instant and the outcome, so nothing here explains why any of them failed.
            </p>
          </>
        )}
      </section>
    </div>
  );
}
