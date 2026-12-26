# Comparing code intelligence tools

The [architecture decisions](architecture-decisions.md) explain what TraceDecay
can verify about a checkout and how standalone and T3 storage differ. Compare
tools on the same revision and use the same source and permissions for each.

## How to compare products responsibly

| Question | What to verify |
|---|---|
| Evidence authority | Whether the product names the project, snapshot/generation, coverage, and source of a result. |
| Data ownership | Whether a client can bypass the product's durable authority or whether writes and maintenance have an explicit owner. |
| Freshness | Whether background convergence and stale/partial states are visible instead of being hidden behind an implicit refresh. |
| Effects | Whether a change has an authorization boundary, preview where appropriate, durable receipt, and recovery semantics. |
| Privacy and network | Whether local processing, remote effects, request metadata, configuration, and offline/denied behavior are described separately. |
| Host support | Whether the claimed host journey can be installed, diagnosed, updated, and removed on the current host version. |

Use the [user guide](USER-GUIDE.md) to inspect a change and save a decision.
Edit a cited file, then check whether the tool reports the stale citation.
