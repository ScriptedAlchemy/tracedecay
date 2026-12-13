# TraceDecay V2 roadmap

Status: active product rewrite. Temporal capture is complete. Retrieval,
production integration, dashboard journeys, stable product contracts, direct
tests, and normal CI remain active delivery work. The repository is not green.

This file is the sole authority for V2 precedence, rejected mechanisms,
delivery order, and acceptance. Numbered plans own semantic product behavior,
failure semantics, fresh-store cutover, and direct acceptance; they are not independent
queues and do not require one delivery branch per document. Historical gap
ledgers and contract-spine artifacts are records, not parallel authorities.

The `TraceDecay V2` roadmap name is independent of contract/schema versioning.
Only an actually independently released public wire/API protocol may retain an
evidence-backed compatibility disposition. V2 persistence is a fresh-store
cutover: the exact final schema/shape is the only accepted TraceDecay database,
store, spool, file, or projection. Any other persisted shape returns typed
`ResetRequired` and requires explicit reset or recreation. There is no storage
compatibility reader, migration, backfill, dual write, or census path, even for
data written by an older installed binary. Delivery sequence, branch history, tests,
historical plans, and a `V1` suffix alone do not establish a public release.

**Released-store admission exception (2026-09-16).** The reset policy below
applies to incompatible, unrecognized shapes, not the released relational
stores proven by tagged DDL or live dogfood evidence. Admit and converge those
stores without resetting project memory, diagnostics, or receipts. Exact
released dense-staging objects may remain as preserved historical data; no
dense runtime, query surface, or new dense writes return. Fresh stores omit
those objects. A modified or incomplete staging inventory remains refused.
This exception takes precedence over the fresh-store-reset wording below.

The root package and every workspace crate, including `tracedecay-sdk`, are
private Cargo packages (`publish = false`) and ship only as tested GitHub
release assets. The TypeScript SDK is packaged and tested for npm trusted
publishing through GitHub Actions OIDC; acceptance covers workflow, package,
and real-daemon conformance rather than a live registry publication.

Core Work and the named Workflow runtime were removed on 2026-12-09.
Plans 11c, 24, and 32 are archival records. Do not restore those APIs, stores,
or views. Retained workflow transcript history is read-only.
Dashboard acceptance is desktop-first, not desktop-only: desktop visual
baselines lead review while responsive, zoom, keyboard, forced-colors, and
accessibility function remain mandatory.

## Product outcome

TraceDecay V2 converges capture, sessions, memory, code intelligence, search,
policy, automation, tools, APIs, integrations, observability, and the dashboard
into one local-first Brain. Every mutable shard has one fenced writer. The
standalone daemon owns its existing databases. In the
[T3 integration](../../../plugin/t3/README.md), T3 owns project collections,
conversation evidence, worker lifetimes and authorization. The scoped native
engine retains a generation in memory and never opens the daemon databases.
The standalone inspection command can use its own explicitly selected decision
file. Losing a host connection cannot select a different writer.

## Completed foundation

- canonical domain/store boundaries and one daemon-owned connection,
  transaction, registry, and routing authority;
- atomic transcript batches, projections, cursors, offsets, observations,
  receipts, and checkpoints with rollback on database or external-payload
  failure;
- path-independent source identities and mandatory structured sanitization for
  every supported Claude, Codex, Cursor, Hermes, Kiro, and Cline-family source;
- bounded checksummed host admission, fair replayable-source scheduling, typed
  backpressure, provider-native identity/relations, and executable native host
  fixtures;
- project-wide memory facts and session/LCM storage shared across branches and
  linked worktrees, with no branch-owned fact store;
- the shared temporal retrieval kernel, explicit refresh, stable pagination,
  canonical summary lineage, and exact final-store hydration;
- daemon shutdown cancellation through host transcript discovery, provider
  ingest, projection drain, and code-index reconciliation, without running
  finalization or derivative refresh after cancellation;
- configuration startup materializes defaults only in a newly created final
  snapshot; a non-final persisted snapshot returns `ResetRequired`, and the
  production configuration client performs exact-project mutations,
  republishes the pinned final snapshot, and records runtime activation;
- the runtime startup path classifies terminal corruption/authority failures separately
  from retryable convergence, scopes convergence to the active project store,
  reuses a source-stamped dashboard build when inputs are unchanged, and reports
  stage timings;
- foreground code search serves the prior complete immutable generation without
  waiting for an in-flight refresh, and bundled-SQLite FTS blob corruption has a
  direct open-and-self-heal regression;
- Memory facts are project-wide; branch retirement neither moves nor merges
  them; and
- the dashboard retains the daemon's production invocation executor, its
  daemon-hosted Settings mutation is directly tested, and its focused backend
  suite executes the diagnostics and workspace routes recorded below.

These foundations do not by themselves establish completion of the active
product journeys or the full verification suite.

**2026-07-27 operator snapshot; not current acceptance.** The bullets below
are a dated operator observation from that day. They are not product
invariants and do not by themselves keep a journey open.

- Doctor currently reports
  `authority_audit_unavailable`, and Cursor Core has a component-ownership
  conflict. Plan 09 owns Doctor composition and Plan 27 owns
  host lifecycle/ownership recovery. The host capability/lifecycle reachability
  fixes do not close this Cursor Core ownership conflict, which remains open.
  (Update 2026-08-07: code repairs landed for both, the doctor composed
  report now consults the real read-only authority-audit pass, and Cursor
  Core content drift is reported as `Drifted` distinct from
  `OwnershipConflict`, with the component-set transaction the sole writer of
  receipt-owned paths and a drift-converges acceptance test. Operational
  closure still requires the measured doctor journey and a clean Cursor
  install/upgrade/doctor pass on an operator machine.)
- Semantic search is disabled by an invalid configuration snapshot. Plan 20
  owns final-snapshot validity and explicit reset/recreation; Plan 31 owns
  semantic activation.
  Exact, lexical, and graph retrieval remain the required available fallback.
  This snapshot does not mean semantic search is product-disabled.
  (Superseded 2026-09-13: dense semantic retrieval is retired by rejected
  decision 11; there is no activation to repair.)
- A live profile was observed 237 minutes stale (the index later reported
  285 minutes stale while this reconciliation was being checked). Plan 25 and
  the active incremental-indexing slice own cadence/freshness diagnosis; the
  new serve-during-refresh behavior does not close that issue.
  That 237-minute staleness observation is superseded by Plan 25's 2026-08-07
  live-profile note that the defect did not reproduce.
- Repository tests and normal CI remain incomplete or failing. Focused local
  success does not establish product acceptance, and unexecuted, skipped,
  empty-filter, or partial coverage must remain unresolved.
- Historical deleted-test and vacuous-verification incidents do not define
  roadmap requirements. The product-relevant gap is direct generation rebuild
  after reopen.

Completed-slice names are historical implementation evidence, not instructions
to recreate a type, file layout, fixture filename, milestone, or gate. A deleted
or renamed mechanism does not mean the feature is missing. Later audits must
first map every retained product, semantic, exact-shape admission, and recovery requirement
to its current canonical owner and direct behavior/regression evidence; only
missing callable behavior or a missing direct regression is a product gap.
Removed planning/evidence machinery is not unfinished product work and must not
be rebuilt.

That rule protects deleted scaffolds, not deleted assertions. A direct test that
covered retained shipping behavior is exactly the "missing direct regression"
case above, so the 2026-07-24 deletions were a restoration backlog against
known-good prior coverage, worked off on 2026-07-28. Restoring them changed no
delivered claim and authorized no reimplementation of the behavior they
asserted. The converse also holds and cost this audit one wrong finding: a
deleted test *path* is not a deleted assertion, so establish that coverage did
not simply move before filing it as lost.

## Delivery rules and practical safety baseline

Every remaining PR must leave a supported user journey working through a real
entry point, the daemon/application kernel, durable state or computation, and a
visible result. Prerequisite contracts ship inside the first journey that uses
them. Compatibility names delegate to the production kernel, and replaced paths
are deleted after the stated recovery boundary. Direct behavior, focused
failure/recovery tests, and normal CI are the evidence.

**Authoritative roadmap acceptance rule.** Never create or recreate
PR-specific acceptance snapshots, owner receipts, gate manifests,
clean/content-addressed checkout snapshots, signatures, attestations,
reveal/trust-root evidence, or giant gate scaffolds. Acceptance is direct
product tests plus simple Linux-only developer benchmarks/evals and truthful
pass/fail/pending summaries; normal Linux/macOS/Windows CI continues to support
the product's default features. This rule does not remove product-runtime
receipts for atomic effects, Git transactions, daemon operations,
or rollback, nor immutable code/session generation identity and real
source/content digests.

The plan set has one minimal baseline. Numbered plans attach these checks to
the product operation that can actually fail; they do not create separate
privacy/security matrices, proof packets, attestations, recheck rituals, or
acceptance gates:

- Logs, telemetry, errors, and checked-in fixtures contain no credentials,
  prompts, private source, provider payloads, or equivalent sensitive content.
  Capture sanitizes before persistence.
- Every read, write, continuation, and expansion uses the exact authorized
  `ProjectId` or `UserProfileId`; paths, labels, CWD, and collection membership
  never substitute for identity or widen scope.
- Actual remote or network boundaries authenticate the caller and authority.
  Every mutable remote shard is fenced to one current daemon writer.
- Destructive Git, host-registration, and protected-configuration operations
  require an explicit preview/confirmation, stale-state compare-and-swap, a
  durable result, and rollback or forward recovery appropriate to the real
  commit boundary.

Actual released public-protocol compatibility, recovery, and truthful
partial/unavailable behavior remain direct product requirements. Git never
rewrites published history,
resolves semantic conflicts, or performs autonomous branch/ref mutation.

## Rejected and superseded decisions

This register is normative. A historical mention of one of these mechanisms is
evidence that it was considered, not permission to rebuild it. Each entry
records the rejected mechanism, the reason, and the retained replacement:

1. **Turso/libSQL as the local runtime is rejected (decided 2026-09-30).**
   Storage stays on rusqlite with bundled SQLite behind the
   `tracedecay-rusqlite-runtime` path and daemon-owned SQLite authority; future
   remote work composes over that authority. `libsql` 0.9.30/0.10-pre is
   async-only with a private raw connection (no online backup, progress
   handler, per-connection limits, worker-thread config, custom functions, or
   statement cache), bundles SQLite 3.45.1 with CVE-2025-29087 unpatched, and
   has the open double-close bug tursodatabase/libsql#2251. `turso` 0.8.1 lacks
   FTS5, cross-process file sharing, and backup/limits. `libsql-rusqlite`
   0.9.30 inherits the old engine. Revisit only when a libSQL release ships on
   current SQLite with #2251 fixed.
2. **Octocrab, `backon`, and `graphql-parser` are rejected here.** They add
   provider-client, retry, and parser abstractions that the one narrow
   read-only GitHub/CI path does not need. Existing `ureq`, shared narrow typed
   Serde DTOs, one compile-time static audited GraphQL query, and explicit
   owner-local bounded retry are the runtime; `gh api` is manual
   troubleshooting only.
3. **PR-specific acceptance machinery is rejected.** Acceptance snapshots,
   owner receipts, gate manifests, clean/content-addressed checkout snapshots,
   signatures, attestations, reveal/trust-root evidence, and giant gate
   scaffolds were planning bureaucracy rather than product evidence. The
   authoritative acceptance rule above replaces them with direct product
   tests, simple Linux developer benchmarks/evals, truthful
   pass/fail/pending summaries, and normal cross-platform CI. Product-runtime
   receipts, authorized repository/worktree/state snapshots, immutable
   generations, and real content/source digests remain required.
4. **Local first-party signing, trust-root, and attestation systems are
   rejected.** No concrete local boundary requires a second origin or release
   authority. Actual remote/network boundaries still authenticate, native Git
   signing policy remains native Git's concern, and content digests may detect
   corruption without becoming signatures or attestations.
5. **Built-in Work orchestration is removed.** The Work dashboard, Plan 24
   task graph, and Plan 32 runtime were removed on 2026-12-09. Session history,
   code intelligence, memory, and Git worktrees remain.
   An independent or session-derived Kanban authority remains rejected.
6. **The Cargo shim and `cargo-slot` are rejected.** The earlier local build
   shim was removed by explicit direction and is not product, contributor, CI,
   or release architecture. Stock Cargo behavior and portable repository
   configuration supersede it. Run ordinary `cargo` commands.
7. **Delivery choreography is not product authority.** Capability plans,
   production callers, direct behavior, and ordinary CI define completion;
   branch, worktree, or pull-request layouts do not.
8. **Synthetic or lookalike provider/observation fixtures are rejected as
   acceptance evidence.** Invented protocol fields can agree with invented
   adapters while proving no provider behavior. Only checked-in real native
   fixtures with recorded origin/version/digest, replayed through the real
   sanitizer and consuming path, are binding; synthetic data may exercise
   isolated non-provider value contracts but cannot satisfy provider or
   observation acceptance.
9. **Custom infrastructure is rejected where a mature maintained library or
   existing TraceDecay authority already owns the mechanism.** Do not add
   bespoke parsers, cursors, caches, retries, transports, or registries that
   duplicate those owners. Custom code is limited to TraceDecay-specific
   authorization, scope, and composition. A design-approved, measured product
   renderer used because admitted libraries do not satisfy the visual contract
   is not an alternate infrastructure authority.
10. **Doctor is read-only diagnostic authority.** Doctor reports typed
    findings, evidence, coverage, freshness, and unavailable state. It owns no
    mutation registry, repair dispatcher, preview/confirm/apply route, cleanup,
    GC, retention action, or recovery command. Configuration and other product
    mutations remain separate explicitly named operations owned by their
    capability; Doctor may link to their documentation but never invokes or
    advertises them as Doctor actions.
11. **Neural dense code retrieval is retired (decided 2026-09-13).** The
    FastEmbed/ONNX Runtime and Model2Vec embedding backends, model catalogs and
    acquisition, ORT execution providers, session pools, code-search vector
    generations, Grafeo vector indexes, exact-flat and ANN vector search,
    neural reranking, semantic activation/qualification/calibration/rollback,
    dense query fusion, and every API, CLI, MCP, LSP, dashboard, installer,
    release, and CI surface that exposes them are deleted, not deprecated.
    Dense retrieval produced an opaque distance that still required source
    inspection, and bought it with model downloads, runtime qualification,
    vector publication, activation state, a long failure-mode surface, and a
    measured full-repository run that reached roughly 19 GiB peak RSS while
    still processing 415,965 documents; Model2Vec shrank the memory but kept
    nearly all of that machinery. `tracedecay-semantic` and
    `tracedecay-semantic-contracts` leave the workspace; `fastembed`, `ort`,
    `ort-sys`, and Model2Vec-only dependencies leave the lockfile; a fresh
    installation downloads no model, loads no inference runtime, builds no
    vectors, and exposes no activation workflow. Released relational stores
    retain their data under the admission exception above; dense retrieval
    is never reactivated. Plan 31 is retired as an authority; its lexical-fallback
    and exact-tier obligations already belong to Plans 05, 15, and 25. The
    retained replacement is exactly three code-intelligence authorities and no
    fourth "semantic" one: lexical search (exact, fielded, phrase, proximity,
    bounded identifier/path splitting, and named query-time aliases that stay
    visible, never a silent alias from "semantic" to lexical), the code
    graph, and source-bound shared-code detection. Shared-code detection
    computes conservative and rename-normalized body tokens during the
    existing parse, persists content-addressed clone payloads, occurrence
    bindings, and exact digest postings inside the sealed code generation,
    serves token-verified exact and renamed copies, and later adds positional
    winnowed fingerprint postings with bounded anchor-chained verification and
    explicit differences. A digest is an index key, never evidence; clone
    facts update at changed-symbol granularity, never gate lexical or graph
    readiness, and report exhausted budgets as partial coverage rather than
    absence. The request-time AST/CFG/call-sequence/shingle/body-vector-cosine
    redundancy scan is deleted with the dense stack; `tracedecay_similar` and
    `tracedecay_redundancy` are redefined over verified shared code and never
    report "dead code", "equivalent implementation", "safe to merge", or a
    single similarity percentage. Deterministic memory, session, LCM, and Work
    machinery has no embedding dependency and is untouched; version-vector
    terms such as `VectorWatermark`, snapshot vectors, and scope digests are
    not vectors in this sense.
12. **Core Work and named Workflow orchestration are removed (decided 2026-12-09).**
    The Work dashboard, Work and named Workflow tools, task graph, runtime,
    handoff APIs, and their stores are deleted, not deprecated. The retained
    `tracedecay_workflows` query path reads transcript-derived workflow history.
    Plans 11c, 24, and 32 are historical design evidence. Do not recreate their
    task graph, scheduler, definition registry, fan-out, handoff, or Work
    projection machinery. Typed reset and stale-store admission remain the
    boundary for old databases that contain retired tables.

### Frontend rejection record

The following entries come from the authoritative 2026-07-25 history brief.
Quoted text is user speech; plan/design consequences are labeled separately.

1. **Module Federation is rejected for the TraceDecay dashboard.** The user
   said it "shouldn't be using Federation" there. The replacement is one
   ordinary Rsbuild application and React tree. A separate T3 build exports
   shared components to the host's React tree. This exception applies only
   to the T3 plugin.
2. **Vite and bundler-ADR ceremony are rejected.** The exact instruction was
   "use rsbuild. no adr. just pick rsbuild." Rsbuild is settled; do not reopen a
   Vite comparison or write an ADR to restate the choice.
3. **The retired dashboard is rejected as an implementation base.** The user
   said to "gut the existing dashboard" for a fresh, industry-leading
   implementation. Retained API compatibility is not permission to restore its
   frontend composition or visual language.
4. **Foundation lanes styling or structuring the product are rejected.** The
   historical instruction was "no styling or strucutring" for foundation
   models. The named model has since been superseded, but one designated design
   owner still owns styling, layout, and dependency selection.
5. **Git-hash-tied record documents are rejected.** The user explicitly did
   not want records "all iver the place tied to git hashes" because they waste
   time and cause agents to redo work after commits. Never create per-commit
   acceptance/evaluation documents, screenshot-record manifests, or evidence
   packets. Direct tests, real-Chrome review, ordinary run output, and truthful
   status in the owning plan replace them. A landed commit identifier may
   annotate one authoritative implementation checkpoint; it does not create a
   separate record or establish acceptance.
6. **A dashboard that does not look world class is rejected.** Beauty is a hard
   acceptance criterion: "its importsnt that it looks really beautiful and
   functional" and "we wanna overhaul anything that isnt magnificent and
   beautful." Function and beauty are simultaneous requirements on every page.
7. **A generic, clinical, simple visual language is rejected.** This is the
   user's named failure mode, not permission to invent a specific palette,
   typeface, spacing system, or motion language on his behalf.
8. **Bottom-panel chrome that steals graph space is rejected.** Controls and
   evidence remain available without crowding the primary interactive field.
9. **shadcn adoption is rejected for now.** The current instruction is "dont
   use shadcn yet" and "just leave it for now"; this is a delivery-first hold,
   not a permanent ban or a ban on investigating compatibility.
10. **The sparse circular single-project Brain is rejected.** The circle
    communicated no readable property and the selected-project view was too
    sparse. Geometry must encode a named real measurement.
11. **A Brain with no visible live neurons during active agent work is rejected.**
    Real activity should visibly fire when agents work; missing activity must
    remain truthful rather than simulated.
12. **Bland vertical lists that consume large screen area are rejected.**
    Lists remain accessible equivalents where needed, but cannot be the bland,
    dominant visual treatment.
13. **"Bland UML" is rejected as the structural idiom.** Structural views must
    connect symbols, files, functions, callers/callees, sessions, facts, and
    surrounding types in a comprehensible field.
14. **Call chains drawn as service boxes are rejected.** They must show
    function/type-level callers and callees, not resemble a service-architecture
    diagram.
15. **The embedded/in-IDE browser is rejected as the visual verification
    surface.** Its viewport is too small. Use real Google Chrome, screenshot
    every page, and manually click through every interaction state.
16. **Anything not magnificent on any page is rejected.** The quality bar
    applies across the dashboard, not only to hero graph surfaces.
17. **Falsified UI is rejected categorically.** "All data must be fully wired
    through to the frontend with no falsified ui"; missing backend behavior is
    implementation work or a truthful typed unavailable state, never a
    plausible zero, fake health, or decorative activity.
18. **Vendored/forked Tailwind is an unconfirmed adjacent-workspace
    inference, not a TraceDecay user rule.** The cited rejection came from a
    bundler-benchmark workspace. TraceDecay may prefer upstream maintained
    integration under the general library-first rule, but no plan may quote the
    user as rejecting vendored Tailwind here without new TraceDecay-specific
    evidence.

**User-stated graph benchmark.** "Look at cosmograph.app i want visuals like
that. relaly beautiful" sets the visual benchmark. It does not select or require
the Cosmograph library; licensing, offline, accessibility, and product-authority
constraints still govern implementation.

**Unresolved desktop/responsive contradiction (owner: user/product owner).** On
2026-07-06 the user said "desktop resolution only please." On 2026-07-25 he
filed the hidden-below-1024px symbol-search bug and required verification at
320/768 widths with axe violations at zero. Neither instruction is silently
discarded. Until the owner decides, the working interpretation is desktop-sized
screenshots in real Chrome while functionality remains present below `lg`; this
is provisional, not a settled product-scope decision.

**Unattributed design axes.** The complete history contains no user statement
selecting typography, colour palette, dark/light preference, spacing scale,
motion, or easing. Specific choices on those axes are design-owner/agent plan
decisions and must never be presented as user preferences. The user's
"kinestetic synastisya" direction was immediately hedged with "i dont wuite
know but you get the idea"; it and "topography of the code base" are
impressionistic direction, not a literal visual or motion specification.

## Retained semantic ownership

These ownership rules prevent duplicate product behavior; they are not separate
delivery phases:

- Plan 01 owns external-source definition/binding identity; Plan 20 owns
  configuration; Plan 06 evaluates authorization; Plans 03/27 sanitize capture;
  and Plan 09 orchestrates effects. Definitions and connectors never become
  alternate identity or persistence authorities.
- Plan 05 owns shared query execution. Plan 23 owns temporal session/LCM truth
  and session-derived evidence spans; Plan 13 owns cross-domain
  `EvidenceSpanRecordV1` anchors. Plan 15 owns retrieval/quantifier evaluation,
  and Plan 25 exact code generations, typed graph evidence, and the
  source-bound shared-code facts (clone payloads, occurrence bindings, and
  postings) sealed inside them; exact lexical inclusion is authoritative and
  there is no semantic augmentation tier (rejected decision 11). Plan 16 owns
  authorized `QueryCollection` / `WorkspaceCollection` identity, membership,
  scope digests, and snapshot vectors; membership never grants ownership or
  authorization. Plan 24 references evidence IDs and anchors without copying
  their authority.
- Plan 35 owns LSP projection, including the versioned TraceDecay context
  extension carried over standard LSP/JSON-RPC framing, and short-lived
  one-way investigation and task-cue handoff projections; Plan 17 freezes the
  two public token-consumption operations and their Rust/TypeScript
  bindings; Plan 08 catalogs only typed, negotiated callable bindings; Plan 09
  owns transport-neutral investigation results; Plan 24 owns task identity,
  ready-commit, cross-worktree, and task-context semantics; Plan 21 binds
  supported surfaces; Plan 37 owns central advisory fanout and read-only
  GitHub stack/review snapshots; and Plan 11 renders those results without
  backend truth. None creates a second diagnostic store, provider contract,
  suggestion channel, task authority, or executor.
- Plan 09 implements and composes the one read-only Doctor application use
  case; Plan 14 owns the historical regression and observable-behavior
  contract; Plan 11 renders only. Plan 20 alone owns
  configuration definitions, precedence, snapshots, behavior/provenance
  digests, activation, and audit. Plan 26 alone owns measurement descriptors,
  cohorts, labels, calibration/drift observations, and denominator-safe read
  models.
- Plan 24 owns task/work graph state, ready-node/decomposition/sizing/model-
  backend recommendation semantics, proposals, and auxiliary requests; Plan 06
  owns pure policy evaluation; Plan 26 owns task/model and retrieval/synthesis
  observations; Plan 32 alone owns synthesis attempts, workflow clocks,
  provider execution, scheduling, history, leases, attempts, effects, retries,
  cancellation, artifacts, and runtime receipts; and Plan 36 alone owns native
  Git preflight/apply/receipt mechanics.

## Authoritative capability sequence

| Capability | Product delivery |
|---|---|
| Sanitized capture (complete) | One real provider from parse through sanitizer, daemon-owned persistence, replay, and restart. |
| Provider capture (complete) | Supported hosts/sources, daemon host-admission for non-replayable events, identities, dedupe, partial input, backpressure, and canonical event relations. |
| Project memory and facts (active) | Project/profile ownership, evidence, corrections, trust, curation, deletion lineage, and generation-bound repository provenance anchors. |
| Session and LCM retrieval (active) | Occurrences, copies, authentic summaries, supersession, current/as-of/evolution retrieval, stable context assembly, and daemon-owned refresh. |
| Code intelligence and lexical retrieval (active) | Deterministic extraction with typed edge authority and coverage, exact occurrence identity plus evidenced/abstaining lineage, generation-bound managed diagnostics/tests, a non-demotable exact/phrase/BM25 tier, typed quantifier inputs, legacy-behavior parity, and typed read-only Git status/diff/history/blame/hunk intelligence enriched by graph impact. Worktree-aware incremental indexing shares content-addressed artifacts and occurrence identity for unchanged content across linked worktrees, while each worktree's manifest and generation keep exact snapshot authority and reads route by exact worktree first. |
| Source-bound shared-code detection (active; replaces retired dense retrieval) | Conservative and rename-normalized body tokens computed during the existing parse for functions, methods, and stably identified closures; content-addressed clone payloads, occurrence bindings, and exact digest postings sealed in the code generation with its publication, privacy domain, budgets, integrity digest, and pagination; token-verified exact and renamed copies through `tracedecay_similar`; repository, revision-pair, branch-diff, PR change-set, and authorized-project-set clone families and review candidates through `tracedecay_redundancy`; then positional winnowed fingerprint postings (`k = 7`, `w = 8`, positions retained) with rare-first posting reads, bounded candidate admission, anchor-chained bounded token diff, separate left/right coverage, explicit differences, and non-transitive verified pairs. Clone facts update at changed-symbol granularity, never gate lexical or graph readiness, and report exhausted posting or verification budgets as partial coverage, never as "no similar implementations". |
| Policy, application, catalog, and configuration (active) | Typed use cases, grants, routing, replay, operations, capabilities, analyzer policy/settings, one runtime configuration authority, daemon-serialized Git index transactions with compare-and-swap and receipts, and typed branch-aware feedback-cycle orchestration. |
| CLI, MCP, HTTP, LSP, and SDK delivery (active) | One revisioned schema authority, dispatcher, binding taxonomy, semantic problem model, capability intersection, executable lifecycle/stream/cancellation contract, stable errors/cursors, canonical output, managed diagnostics, semantic parity, Git preview/apply bindings, and negotiated context and handoff operations. |

All code consumers share one incremental-indexing rule: host
after-file-edit hooks are the primary change hint (with an off-by-default
opt-in filesystem watcher as a non-agent-driven fallback) and only wake bounded
work; native `gix` status/index/tree reconciliation, driven lazily by a
three-tier freshness ladder (per-query `.git` metadata fingerprint, configurable
bounded-staleness threshold, identity re-resolution backstop), defines the
changed path set; Tree-sitter `InputEdit` plus `changed_ranges`
narrows warm parsing; content and descriptor digests suppress no-ops; immutable
worktree generations keep identity exact; and only changed chunks and evidenced
dependency closures reach lexical projection and clone-fact extraction. Partial
generations never publish, and exact/lexical/graph search remains available
while clone postings backfill.

## Feedback in every supported host

**User outcome.** After an edit or stop event, a user receives TraceDecay
diagnostics and impact plus read-only CI failure localization, GitHub review
threads, and concurrent-agent proximity in the supported host surface they
already use.

**End-to-end production path.** Bounded hook or host events enter the daemon
and synchronously return only a receipt or already-ready guidance. Context
Scout, model work, feedback refresh, and GitHub/CI/proximity acquisition run
asynchronously; the branch-aware feedback cycle resolves generation-bound
evidence, and one semantic result is projected through Claude Code LSP,
Cursor desktop native diagnostics without duplicate analyzers, OpenCode's
custom LSP configuration without starting a second analyzer for the same
language, or the supported hook/MCP/CLI capability path for Cursor cloud,
Codex, Hermes, Kiro, Kimi Code, OpenCode, Cline-family, and other admitted
hosts. Producers contribute to the canonical feedback readers without
changing their transport.

**Implementation and deletion.**

- Ship asynchronous suggestions, host capability detection, install/upgrade/
  uninstall, forward recovery after interruption, and stock-host conformance as
  part of this callable path, including
  Kimi Code manifest/global `PostToolUse` and `Stop` hooks plus MCP and
  skills/commands, and OpenCode local JS/TS plugin events, custom LSP
  configuration, MCP, custom agents/skills, and commands (prompt templates).
- Keep GitHub review access read-only: never post, update, resolve, reply to,
  dismiss, or fabricate review content.
- Remove provider-local feedback logic and duplicate diagnostic/suggestion
  routes once each host delegates to the production cycle.

**Library-first implementation defaults.** Keep the shipped LSP gateway
and protocol structs; add no otherwise-unused `lsp-types` dependency.
`async-lsp` remains a later candidate only if a measured conversion deletes
gateway code and leaves one `lsp-types` version. GitHub/CI acquisition uses
existing `ureq`, shared narrow typed Serde DTOs, and one compile-time static
audited allowlisted GraphQL query; `gh api` is the manual troubleshooting
fallback, not a runtime
dependency. This replaces new provider clients, dynamic GraphQL parsing, and
source-local JSON models while retaining read-only methods, exact provider
identity, pagination, freshness, coverage, rate-limit, and typed failure
states; schema drift or missing required fields yields typed unavailable or
the manual fallback, never Octocrab, `backon`, or `graphql-parser`. Context
Scout reuses existing provider adapters before admitting `genai`; `genai` must
delete multiple transports without AWS-LC/Reqwest duplication and pass
cancellation, schema, and cost fixtures, otherwise the adapters and
deterministic Scout remain. Hermes configuration uses `yaml-edit`, supported
hosts use their official SDK/plugin APIs, and all hosts retain the existing
atomic-write/lifecycle kernel; an unproven host API or lossless edit blocks
mutation and reports typed unavailable instead of falling back to bespoke
text rewriting.

**Direct acceptance.** Exercise real edit/stop events in each supported host,
including Kimi Code `PostToolUse`/`Stop` and OpenCode `file.edited`,
`tool.execute.after`, `session.idle`/`session.status`, and LSP event paths;
refresh real checked-in CI/review provider fixtures; verify exact evidence and
proximity tiers; and prove bounded backpressure, restart, OpenCode
custom-LSP duplicate-analyzer avoidance, and truthful provider-unavailable
behavior,
including an explicit Cline-family route or evidence-backed typed unavailable
result. Exercise the official install/upgrade/uninstall flow for Kimi Code and
OpenCode; prove competing-extension refusal, partial-failure reporting, and
forward recovery after interrupted lifecycles without file-edit undo. Normal
Linux/macOS/Windows CI covers supported-host default-feature compatibility.

Dashboard investigation, multi-root scope, remote delivery, and workflow
composition are required dependent capabilities described below.

## An operable flagship product

**User outcome.** From one dashboard, a user can inspect the Brain, move from a
finding to exact evidence, understand Doctor status, change supported settings,
and inspect truthful Observatory/Costs data.

**End-to-end production path.** The shared dashboard shell and Brain/Explorer/
Loom investigation surfaces request canonical application results, progressively
disclose anchored diagnostics, CI/review/proximity evidence and health, and
send authorized configuration commands through their named daemon operation.

**Implementation and deletion.**

- Ship exactly the original twelve dashboard workspaces. Brain, Explorer,
  Loom, Sessions, Agents, Code, Knowledge, Delivery, Automations, Observatory,
  Costs, and Settings, plus Work as the thirteenth workspace, with
  renderer-neutral semantics, a permissive default
  renderer, keyboard/accessibility parity, typed SLOs, and denominator-safe
  measurements with provenance, coverage, cohort, temporal delta, uncertainty,
  and calibration validity. Work renders the canonical Plan 24 graph and the
  complete callable Plan 32 runtime.
- Plan 09 remains the sole Doctor use-case implementation/composition
  authority, Plan 14 its historical regression/behavior contract, and Plan 26
  the measurement authority; the Plan 11 UI renders supplied results and never
  computes a second grade, readiness score, action policy, or backend
  truth.
- Optional GPU or commercial adapters may draw or accelerate only; they never
  own graph, query, storage, health, readiness, scheduling, ranking, or
  mutation semantics.
- Delete dashboard-local health, configuration, and action logic replaced by
  canonical application operations.

**Implementation architecture.** Finalized 2026-07-23 in
[Plan 11](11-dashboard-frontend.md) §"Finalized implementation architecture"
(fresh single-app rebuild on Rsbuild, decided, no ADR; React Router, TanStack
Query, bounded Zustand, Zod over one generated contracts module, Radix +
Tailwind v4 semantic tokens, TanStack Virtual, `d3-force` default graph
adapter, ECharts as the single charting library, SSE monotone reducer). The
legacy multi-bundle dashboard was removed the same day; Plan 11 is the single
authority for frontend structure, styling, and dependency decisions.

**Implementation checkpoint (2026-07-25; not acceptance).** The real
`app-dist` application is served at `/` and the legacy placeholder is isolated
at `/legacy`; formerly claimed unsupported Settings capabilities are
served by the existing backend and the UI now renders real capability and
authority-failure state; storage budget findings and unreadable storage roles
are preserved; graph failures render truthful partial/unverified state with
discriminated registry outcomes, scoped failures no longer masquerade as
`not mounted`, and Agents, Costs, Knowledge, and Sessions preserve unavailable
reads; Explorer owns its coordinator and source-local query binding, LCM
size/read-context support and direct accessibility coverage; Loom has explicit
time boundaries; and the Delivery, Explorer, Doctor,
storage telemetry, Loom, asset serving, and feedback-observation paths are
implemented.

**Verification correction (2026-07-27).** Direct backend and frontend coverage
now reaches Settings CAS, Delivery, Explorer routes, Doctor, storage telemetry,
Loom, asset serving, and all dashboard workspaces. The daemon-hosted dashboard
uses the production invocation executor; an unavailable control plane remains
typed unavailable, while a real daemon-hosted Settings mutation proves apply,
durable reread, and stale-revision rejection. Exact test names and counts are
run output, not roadmap status.

Acceptance remains open on the Plan 11 renderer parity/fallback behavior,
real-Chrome visual review, manual assistive-technology completion, and the
usability study. The Plan 11 performance and payload budgets and the
sustained-update rates were withdrawn by owner decision 2026-07-31; Plan 11
records the withdrawal.

**Direct acceptance.** Starting from a real host feedback finding, navigate to
retained evidence, diagnose an injected operational fault, make a supported
setting change through the separate configuration authority, observe the
resulting state, and verify accessibility, cancellation, restart,
denied-action, partial-data, and unavailable-provider behavior. Doctor itself
remains read-only. Run those direct tests and normal repository CI; do not
create a separate dashboard/Doctor acceptance gate.

Multi-root operation, workflow definition lifecycle, placement,
fan-out/synthesis/recovery, calibration, automation execution controls, and
host/LSP task handoff are required dependent capabilities described below.

## Authorized multi-root local work

**User outcome.** A user can query, inspect diagnostics, and act across an
authorized set of repositories and worktrees without losing scope, evidence,
coverage, or Git safety.

**End-to-end production path.** An explicit scope selection resolves stable
project/repository/worktree identities, freezes a scope digest and per-shard
snapshot/continuation vector, executes deterministic graph/query/LSP federation, returns
globally routable anchored evidence with typed coverage and rank fallback, and
fans changes out from the daemon. An explicit Git request follows
preflight/preview/apply/receipt through the same authorized scope.

**Implementation and deletion.**

- Include native worktree and local-stack inventory without treating paths as
  identity, plus clean, no-conflict, policy-approved fast-forward, two-parent
  merge, and exact cherry-pick operations.
- The optional private-preview GitHub Stacked PR reader reports
  `Unavailable | PrivatePreviewDisabled | Enabled | Degraded`; standard Git,
  another forge, and no-Git work remain fully supported.
- TraceDecay never invokes an automatic rebase, force-push, semantic-conflict
  resolution, or GitHub cascading stack rewrite.
- Delete CWD inference, path identity, client-side fanout, mutable pagination,
  and any Git operation that bypasses canonical preflight and receipts.

**Library-first implementation defaults.** Retain existing `gix`, `notify`,
and Tokio for Git object/ref intelligence, filesystem observation, and bounded
async work. Persist and query the rebuildable branch-stack projection through
the canonical embedded Grafeo projection authority in `tracedecay-graph-db`;
use small standard-library
collections only to validate one bounded admitted snapshot. This replaces new
Git parsers, watcher loops, async coordination, and a second graph model while
retaining TraceDecay's stable identities, frozen scope, exact native snapshots,
preflight/apply separation, compare-and-swap, journaling, and receipts. If
`gix` or the fixed native plumbing cannot prove a state, keep it read-only or
block apply; do not add `git2` or another graph authority.

**Direct acceptance.** Query and diagnose across multiple authorized roots,
resume against frozen state, follow evidence to its owning root, reject scope
or watermark drift, then preview and perform each legal clean Git operation.
Verify unauthorized roots, conflicts, partial shards, unavailable private
preview, restart, and receipt recovery through direct multi-root and Git-safety
tests plus normal repository CI, without a separate acceptance gate.

Remote authority and task execution topology are required dependent
capabilities described below.

## A remote shared Brain

**User outcome.** Enrolled machines can capture while offline, reconnect and
sync, query shared state, back up and restore it, and fail over without creating
multiple mutable authorities.

**End-to-end production path.** An enrolled node records sanitized offline
capture, authenticates to the current fenced authority on reconnect, and sends
duplicate-tolerant batches to the fenced shard authority. The sink admits each
effect once, publishes receipts and verified cache/replica state, serves remote
queries and node-local LSP overlays, and supports staged backup, restore, and
failover under a higher fence.

**Implementation and deletion.**

- Preserve deletion replay, Git correlation, analyzer policy, gap
  evidence, and recovery state across backup, restore, and authority transfer.
- Enforce the current fence at every durable mutation and publication sink;
  replicas and caches never turn admission into authority.
- Immutable capture or replicas may improve integrity and reads, but CRDT,
  wall-clock, multi-primary, or replicated-SQLite convergence never owns
  canonical mutation.
- Delete provisional remote writers, unfenced publication, and caches that
  cannot identify their generation and current authority.

**Library-first implementation defaults.** Build on the existing HTTP/SSE,
rustls, and daemon-owned rusqlite runtime paths. At a concrete delivery
integration, consider
`reqwest` plus `eventsource-stream`, `tokio-util`, `zstd`/`tar`,
`object_store`, or Hickory only when the dependency deletes identified stream,
cancellation, compression/archive, object-backend, or discovery mechanics and
passes compile-time and resource admission. TraceDecay's authentication,
revocation, fencing, single-writer admission, replay identity, coverage,
backup/restore verification, and failover semantics remain above those
libraries. If admission fails or the integration is not yet concrete, retain
the existing path or report the capability unavailable; do not add
HMAC/attestation layers or speculative transport abstractions.

**Direct acceptance.** Capture offline, reconnect with duplicates and gaps,
observe exactly-once admitted effects, query from another enrolled node, then
back up, restore, and fail over while stale epochs are rejected. Verify
partition/restart recovery, revoked enrollment, authenticated manifests,
deletion replay, and unavailable authority through direct remote durability
journeys and normal repository checks.

Multi-primary mutation and automatic conflict convergence are not product
paths. Executable work orchestration is a required dependent capability.

## Complete workflow execution

**User outcome.** Building on the canonical work graph, core projections,
and minimal real provider runtime, a user can define and activate advanced
workflows, execute bounded fan-out/review/synthesis/recovery, inspect advanced
placement and calibration, control execution from Automations, and hand tasks
off through supported hosts and LSP without creating a second authority.

**End-to-end production path.** A typed task request becomes daemon-owned,
deterministically replayable versioned task/ticket DAG state and `TaskId`-rooted
losslessly expandable evidence. Compact context drills through Plan 23
narrative retrieval, Plan 13 anchors, Plan 25 code generations, and the owning
Git, CI, diagnostic, review, artifact, and runtime stores; summaries never
replace exact evidence or widen authority. The product presents Kanban, DAG,
timeline, causal, and workload views plus calibrated task-shape, decomposition,
sizing, routing, handoff, and recovery proposals. Only an explicitly admitted
step enters the daemon-owned workflow runtime, which negotiates a provider,
schedules and leases an attempt, records effects, artifacts, cancellation/
retry, review, outcome, and calibration, and returns a non-auto-applied replan.

**Implementation and deletion.**

- Preserve evidence/history relations, governed experience recall, selective
  escalation, isolated independent review, bounded recovery, graph-native typed
  auxiliary-attempt requests, model-capability profiles, and explanations with
  raw values, provenance, coverage, uncertainty, and calibration validity.
- Canonical task retrieval rejects demonstrated expertise. Authorized expertise
  context may appear only in an ephemeral interactive view and never enters
  durable evidence, completion, routing, or product truth.
- `TaskId` and Work do not require Git, worktrees, branches, PRs, GitHub, or
  stacks. Execution placement, branch topology, review topology, and
  integration strategy remain independent: no-Git tasks, unbranched,
  independent, or locally stacked worktrees without PRs, and PR stacks without
  managed worktrees all remain valid.
- Claude-designated work uses native Claude Code CLI, never Hermes Anthropic.
  Codex app-server is preferred; an explicit policy/configuration-bounded Codex
  CLI fallback is reported rather than hidden.
- Workflow steps may consume canonical advisory, remote, and Git operations, but do not
  reacquire first availability, native Git authority, or GitHub review-content
  writes. Runtime effect/audit receipts orchestrate admitted Git effects without
  replacing Plan 36 preflight/apply/receipt semantics.
- Delete task-local schedulers, provider execution paths, private evidence
  copies, automatic graph mutation, alternate workflow clocks or receipts,
  task-specific databases/projector runtimes, board query DSLs, and universal
  query ASTs.

**Library-first implementation defaults.** Persist and query rebuildable
task/workflow DAG projections through the canonical embedded Grafeo projection
authority in `tracedecay-graph-db`; use small standard-library collections only
to validate one immutable definition.
Use `tokio-util` for cancellation, existing Tokio timers and `DelayQueue` only
for mechanical waiting, Serde plus
`schemars`/`jsonschema` for definition validation, rusqlite transactions for
atomic claims/effects/publication, `process-wrap` for admitted child-process
containment, and `d3-dag` for dashboard layout. These replace a second graph
model, cancellation tokens, waiting queues, schema walkers, transaction
choreography, process-tree handling, and DAG layout while retaining Plan 24
task semantics, explicit admission, one runtime clock, cumulative budgets,
leases/fences, exact provider identity, effect receipts, and non-auto-applied
replans. Retry eligibility, attempts, caps, jitter, and receipts remain
TraceDecay-owned. Reject a library when it requires a second scheduler, state
machine, journal, or authority model; add no workflow platform, PTY layer,
`statig`, retry library, or outbox framework, and keep the existing atomic
outbox publication semantics.

**Direct acceptance.** Create and evolve work, drill from compact context to
exact evidence, review decomposition/sizing/model proposals, admit steps against
real supported provider adapters, inspect progress/effects/artifacts/outcomes,
exercise cancellation/retry and independent review, and accept or reject a
replan. Cover no-Git and Git-backed placements, provider unavailable/fallback,
lease loss, restart/replay, and exact project scope through direct task/runtime
journeys and normal repository checks.

Public SDK coverage is required for the complete workflow surface. Suggestions
never silently choose a model, mutate the graph, or execute an unadmitted step.

## Supported external development

**User outcome.** Rust and TypeScript users can perform every
supported public TraceDecay operation, including graph,
task-intelligence, and workflow additions, through first-party SDKs with the
same behavior and lifecycle as built-in surfaces.

**End-to-end production path.** Revisioned published names, schemas, and
OpenAPI bind each SDK to the production API; clients exercise representative
operations from every supported public family plus the complete work
loop, handle paging/streams/cancellation/problems/receipts and resume after
disconnect through the same application/runtime behavior as built-in
surfaces. Negotiated Plan 35 actions may consume either single-use public
handoff token: feedback/diagnostic cues open the owning investigation
operation, while ready-commit/cross-worktree/task cues open the owning Plan 24
task operation. Both delegate through their owning application operation,
reauthorize exact scope, and never carry or apply an edit.

**Implementation and deletion.**

- Freeze names and schemas only after the operations are accepted, and test
  oldest-supported and current clients for structural, semantic, and lifecycle
  compatibility.
- Keep authorization, scoring, policy, query, retry, scheduling, and effect
  semantics server-side. Delete handwritten or generated client behavior that
  competes with the production kernel.

**Library-first implementation defaults.** Derive accepted wire contracts from
Serde plus `schemars`; admit Aide only after typed DTOs exist and only when it
removes route/OpenAPI glue without creating parallel models. Generate
TypeScript wire models, then keep handwritten lifecycle façades
over Rust `reqwest` and browser/Node `fetch`; use
`oasdiff` and ecosystem semver tooling for compatibility checks. This replaces
hand-copied wire types, route schema glue, SSE framing, and bespoke
compatibility comparison while retaining server-owned authorization, retry
directives, paging, cancellation, reconnect/resume, receipts, and idiomatic
client lifecycle. If generation loses required union/error/stream semantics,
keep or repair the typed façade and reject the generator/Aide path rather than
weakening conformance.

**Direct acceptance.** Run behavioral/lifecycle conformance for every
supported public operation through both published SDKs against local and
an enrolled remote authority, including representative complete journeys for
each capability family, the create/evidence/admit/monitor/cancel/resume loop,
version negotiation, paging, streaming interruption, typed failure and retry
directive, unavailable capability, receipts, and cross-version compatibility.
Produce and consume both the investigation and task handoff token through
Rust and TypeScript; prove exact destination, scope, authorization,
single-use expiry, policy-safe non-enumeration, wrong-scope/expired/
unauthorized behavior, and local/remote semantic parity. LSP only opens the
owning surface; it retrieves no task body and mutates no work. Compilation,
generated declaration coverage, or schema equality alone is not acceptance.

Final-schema enforcement and deletion of old-store compatibility are required
for the same final product.

## Final V2 fresh-store reset

**User outcome.** TraceDecay opens only the exact final V2 persisted shape.
An existing database, store, spool, file, or projection with any other shape
returns typed `ResetRequired`; the operator explicitly resets or recreates it.
Independently released public wire/API protocols keep only their separately
evidence-backed compatibility surface.

**End-to-end production path.** Store admission validates the exact final
schema before any read, write, replay, or projection. Mismatch reports
`ResetRequired` before interpretation; explicit reset or recreation makes a
clean final store. No old data is converted, read, shadowed, backfilled, or
dual-written.

**Implementation and deletion.**

- Record compatibility dispositions only for actual independently released
  public APIs and wire protocols; they never authorize a persisted-state
  reader or conversion.
- Reject every non-final persisted shape with `ResetRequired`; retain no
  reverse cutover, compatibility reader, migration, backfill, dual write,
  shadow read, or census machinery.
- Delete superseded V1 implementations, adapters, flags, branches, and all
  storage-transition machinery with the reset.

**Library-first implementation defaults.** Reuse exact-schema validation,
SQLite reset/create, and fault-injection seams. An operator-owned backup may
preserve bytes for inspection, never as conversion input. Do not add migration
or recovery orchestration or claim success from schema-only evidence.

**Direct acceptance.** Prove final-schema admission, typed `ResetRequired` for
every incompatible persisted shape, explicit reset/recreation, and no legacy
read/write/conversion path. Verify independently released public wire/API
compatibility separately from storage admission.

Old TraceDecay persisted state is not a recovery input or read path.

## Measured product speed

**User outcome.** The complete production journeys are
demonstrably faster or cheaper without changing their results, safety, or
recovery behavior.

**End-to-end production path.** Production instrumentation identifies a
bottleneck in database access, synchronization, projection, indexing,
cache/generation handling, host feedback, dashboard investigation, multi-root
query/Git, remote sync/recovery, task-intelligence evidence/calibration/
proposal, workflow execution, SDK lifecycle, final-store admission, or repository-controlled
developer builds. A focused implementation changes that path, recomputes the
same observable result, and is retained only when repeated comparisons show a
practical gain.

**Implementation and deletion.**

- Compare the same real Linux developer workload before and after a candidate,
  report raw samples and practical deltas, and keep crash/restart correctness
  in direct product tests and normal cross-platform CI.
- Preserve exact/lexical fallbacks, project/user isolation, receipts,
  determinism, coverage, and recomputation equivalence.
- Developer-build improvements may change portable manifests, profiles,
  features, build settings, and build scripts only when the same workload
  improves and stock-Cargo contributor, CI, release, and publication behavior
  remains valid.
- Delete ineffective candidates, obsolete slow paths, and one-off measurement
  code that is not production instrumentation or a reproducible regression.

**Library-first implementation defaults.** Reuse existing `tracing`,
`sysinfo`, and Criterion diagnostics, with `psutil` only in the Python soak
harness. This replaces custom telemetry collectors, process sampling, and
microbenchmark plumbing while retaining real-journey oracles, practical
before/after comparisons, resource observations, and semantic/recovery
equivalence. Missing Linux measurement coverage yields a truthful pending or
insufficient result; it does not justify a benchmark service, performance
protocol, or new measurement authority.

**Direct acceptance.** Re-run representative shipped journeys before and after
each retained change on Linux, reproduce the gain and equivalent result, and
pass direct final-shape admission, recovery, deletion, and cross-platform default-feature
CI tests. No universal score, public benchmark rank, or paper threshold
substitutes for product evidence.

Unmeasured speculative optimizations and placeholder benchmarks do not ship.

## Compact owner reference

- Capture, storage, and memory: [Plans 01](01-domain-crate.md), [02](02-store-crate.md),
  [03](03-capture-crate.md), [04](04-projectors-crate.md), and
  [18](18-secret-detection-redaction-and-private-data-safety.md).
- Temporal, lexical, and shared-code retrieval: [Plans 05](05-query-crate.md),
  [15](15-search-quality-evaluation-and-retrieval-research.md),
  [23](23-session-lcm-temporal-retrieval-and-evaluation.md), and
  [25](25-code-intelligence-indexing-crate.md).
  [Plan 31](31-native-fastembed-semantic-code-search.md) is retired by
  rejected decision 11 and is archival.
  Indexing runtime is `tracedecay-code-index-runtime`; generation retention is
  `tracedecay-code-index-retention`.
- Policy and delivery surfaces: [Plans 06](06-policy-crate.md), [08](08-tool-catalog-crate.md),
  [09](09-application-crate.md), [10](10-api-crate.md),
  [17](17-official-public-api-and-sdks.md),
  [20](20-configuration-control-plane.md),
  [21](21-cli-mcp-tool-surface-and-output-unification.md),
  [34](34-workspace-refactoring.md),
  [35](35-daemon-lsp-gateway-and-universal-diagnostics.md),
  [36](36-git-aware-change-context-and-index-transactions.md), and
  [37](37-branch-aware-feedback-cycle-pr-review-and-agent-proximity.md).
- Host feedback: [Plans 07](07-hooks-crate.md), [22](22-incremental-context-scout-and-suggestion-envelopes.md),
  [27](27-cross-host-agent-plugin-bundles.md), [35](35-daemon-lsp-gateway-and-universal-diagnostics.md),
  and [37](37-branch-aware-feedback-cycle-pr-review-and-agent-proximity.md).
- Dashboard and retained history: [Plans 11](11-dashboard-frontend.md),
  [11c](11c-work-workspace-design.md),
  [14](14-historical-failure-regression-matrix.md),
  [24](24-canonical-task-plan-graph-and-multi-agent-executor.md),
  [26](26-observability-accounting-and-usage.md),
  [32](32-dynamic-workflow-runtime-and-sdk.md), and
  [37](37-branch-aware-feedback-cycle-pr-review-and-agent-proximity.md).
  Plans 11c, 24, and 32 are archival under rejected decision 12.
- Multi-root local operation: [Plans 05](05-query-crate.md), [16](16-cross-project-repository-worktree-scope.md),
  [35](35-daemon-lsp-gateway-and-universal-diagnostics.md),
  [36](36-git-aware-change-context-and-index-transactions.md), and
  [37](37-branch-aware-feedback-cycle-pr-review-and-agent-proximity.md).
- Remote shared authority: [Plans 28](28-remote-multi-machine-shared-brain.md),
  [35](35-daemon-lsp-gateway-and-universal-diagnostics.md), and
  [37](37-branch-aware-feedback-cycle-pr-review-and-agent-proximity.md).
- Retired Workflow execution record: [Plans 01](01-domain-crate.md), [02](02-store-crate.md),
  [03](03-capture-crate.md), [04](04-projectors-crate.md),
  [05](05-query-crate.md), [06](06-policy-crate.md),
  [09](09-application-crate.md),
  [11](11-dashboard-frontend.md),
  [13](13-research-provenance-and-context-anchors.md),
  [14](14-historical-failure-regression-matrix.md),
  [16](16-cross-project-repository-worktree-scope.md),
  [20](20-configuration-control-plane.md),
  [21](21-cli-mcp-tool-surface-and-output-unification.md),
  [22](22-incremental-context-scout-and-suggestion-envelopes.md),
  [23](23-session-lcm-temporal-retrieval-and-evaluation.md),
  [24](24-canonical-task-plan-graph-and-multi-agent-executor.md),
  [26](26-observability-accounting-and-usage.md),
  [27](27-cross-host-agent-plugin-bundles.md),
  [32](32-dynamic-workflow-runtime-and-sdk.md),
  [35](35-daemon-lsp-gateway-and-universal-diagnostics.md),
  [36](36-git-aware-change-context-and-index-transactions.md), and
  [37](37-branch-aware-feedback-cycle-pr-review-and-agent-proximity.md).
- Public SDKs: [Plans 08](08-tool-catalog-crate.md),
  [12](12-root-compatibility-migration.md),
  [13](13-research-provenance-and-context-anchors.md),
  [17](17-official-public-api-and-sdks.md), and
  [19](19-system-defragmentation-convergence-and-extensibility.md).
- Final-shape admission: [Plans 08](08-tool-catalog-crate.md),
  [12](12-root-compatibility-migration.md),
  [13](13-research-provenance-and-context-anchors.md),
  [17](17-official-public-api-and-sdks.md),
  [19](19-system-defragmentation-convergence-and-extensibility.md),
  and every component section whose independently released public API protocol
  crosses the fresh-store boundary.
- Measured performance: [Plan 33](33-end-to-end-performance-optimization.md) and
  [Plan 38](38-storage-retention-size-and-efficiency.md)'s compaction and
  size-telemetry budgets, plus
  [Plan 39](39-embedded-grafeo-graph-database.md)'s embedded graph
  storage cutover and
  [Plan 40](40-partitioned-generation-storage-and-zero-copy-replay.md)'s
  partitioned generation storage, which supersedes the monolithic sealed
  generation envelope as the long-term storage design.

Embedded graph storage
([Plan 39](39-embedded-grafeo-graph-database.md)) threads through the active
delivery slices rather than creating a standalone product or service.
`tracedecay-graph-db` is the sole Grafeo dependency boundary and is graph-only:
its vector indexes retire with dense retrieval (rejected decision 11). Code,
Git, session/LCM, memory, Work, and workflow crates keep their typed domain
contracts while graph-shaped data moves off custom adjacency structures and
SQLite. Relational journals, receipts, raw content,
configuration, and execution fencing remain in SQLite. The cutover is
fresh-profile, embedded, in-process, and single-authority: no sidecar,
`petgraph`, migration, backfill, dual-write, or compatibility reader.

The storage redesign ([storage plan](../storage/README.md), decided 2026-10-16)
is the authority for storage classes, the per-repository store set, the shared
storage executor, checkpoint ownership, corruption containment, class budgets,
repository identity and the storage cutover order. Where it conflicts with Plans
02, 38, 39 or 40, or with the reset-only rule for durable and authoritative
stores, it wins; its "What this supersedes" section lists each point.

Storage retention, size, and efficiency
([Plan 38](38-storage-retention-size-and-efficiency.md)) threads through the
remaining capabilities rather than owning a separate delivery stage. Durable
facts and memory are project-wide; branch and worktree identity may remain
provenance but never selects, shards, clones, or owns a fact database. The
storage runtime owns bounded retention, compaction, exact registry retirement,
debris quarantine, and one-content-copy enforcement. Session retention keeps
raw and projected evidence deduplicated while LCM summary nodes retain
losslessly expandable source references. Plan 09 exposes the corresponding
storage findings through read-only Doctor composition over Plan 26 telemetry;
Doctor never invokes cleanup, GC, retention, relink, or recovery. Store soft
budgets are owner-configured and inert by default. Direct validation uses an
isolated profile and proves size reduction without reading or mutating the
operator profile.

The remaining delivery proceeds by complete product journeys under this index.
Branch, pull-request, merge, worktree, and SHA choreography is not roadmap
authority.
