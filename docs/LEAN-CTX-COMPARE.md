# TraceDecay and lean-ctx

Use TraceDecay to trace callers, check source evidence and recall project
decisions. The [architecture decisions](architecture-decisions.md) explain
how the host checks which checkout supplied an answer and whether its sources
are still current.

[lean-ctx](https://github.com/yvgude/lean-ctx) focuses on managing how much
context reaches an agent, including file reads and shell output. To compare
the tools, measure both the amount of context sent and whether the agent can
still identify the source of its answer after a file changes.
