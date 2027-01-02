# Bramblewick verification routes

Start with [launch and doctor](../SKILL.md). Use the same shell for each command. Pair installed runs with the [live route](../../navigate-bramblewick/SKILL.md) for gameplay claims.

| Question | Drive | Inspect |
| --- | --- | --- |
| Can I walk and recover focus with keyboard and touch? | `"$walk" village` and `"$walk" touch` | [Streets](streets.md) |
| Can I enter a file, follow a call and retrace it? | `"$walk" rooms` | [Interiors](interiors.md) |
| Can I inspect impact and reopen the same citation? Does a real agent stand at its file? | `.github/tools/remote-canary/real-run.sh` on Linux | [Decisions](decisions.md) |
| Can I walk across a project boundary and return? | `"$walk" travel` | [Travel](travel.md) |
| Does the map keep to its ground when the panel changes shape or is opened again? | `"$walk" terrain` | [Streets](streets.md) |
| Does one world last through dock, full view, a thread switch, a visit and a request on T3's own stage? | `"$walk" stage` | [Host actions](host.md) |
| Does a resident lead to the correct request and source? | `"$walk" world` | [Host actions](host.md) |

Run `"$walk" full` for every `$walk` row. Record where the first mismatch occurred. A failed prerequisite leaves later steps unverified.
