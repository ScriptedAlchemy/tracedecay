# Architecture decisions

## Application and storage

The standalone CLI and T3 run the same Effect application. The CLI resolves a
physical Git checkout and uses files selected by the operator. T3 supplies
project scope, storage, conversation evidence and tasks. Neither host starts
a TraceDecay daemon. A standalone session cannot inherit T3 permissions.

The [native engine](../crates/tracedecay-engine-node/README.md) indexes supplied
source and returns code evidence. The host owns durable decisions and message
history, so rebuilding an index cannot erase them. The retired Rust
application’s files [stay in place](USER-GUIDE.md#upgrade-from-the-rust-application).

## Checkout identity and evidence

Linked worktrees can share project decisions. Each citation keeps the checkout,
relative path and digest of the bytes it came from. [Decision review](../plugin/t3/README.md#inspect-a-worktree-and-save-a-decision)
reports when a file changed, belongs to another worktree or cannot be checked.
A missing source or a partial read cannot establish that a search found nothing.

[Summaries](../plugin/t3/README.md#opt-in-to-thread-summaries) retain references
to the underlying messages. Recheck scope and source revisions before publishing
or returning a summary. Withhold it when the evidence changes.

## Index lifetime

Each [reader](../plugin/t3/OWNERSHIP.md#application-boundaries) admits one read
at a time and retains at most four checkout generations. An interrupted request
holds its turn until native work settles. A failed rebuild leaves the previous
generation available. A successful rebuild publishes the successor together
with its matching file roster and query selector.

The [index builder](../crates/tracedecay-code-index/src/production/mod.rs)
shares immutable file data across compatible generations. It resolves the graph
again because an edit can change the meaning of a reference in an unchanged
file. Both generations count against the memory budget until the engine
[replaces the current index](../crates/tracedecay-engine-node/src/generation.rs).
