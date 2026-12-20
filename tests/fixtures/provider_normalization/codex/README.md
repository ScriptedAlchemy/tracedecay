# Archived Codex rollout inputs

The former transcript importer handled native rollout records for session
metadata, agent messages, function calls, goals, plans and task lifecycle
events. The checked-in envelopes preserve its output.

`thread_goal_updates.input.json` is a redacted four-record production
sequence. It contains an active goal, a token and time update, an objective
change and a pause. Provider keys, nesting, statuses, and counter transitions are
preserved. Session and objective payload values are replaced with stable
fixture-safe values.

The [store projection test](../../../../crates/tracedecay-store/src/canonical_projection.rs)
uses `thread_goal_updated.expected_envelope.json` to check that the goal
appears as one system message with its original text and timestamp.
