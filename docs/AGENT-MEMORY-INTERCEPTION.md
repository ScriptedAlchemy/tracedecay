# Agent memory interception: Codex CLI & Cursor × TraceDecay fact store

**Status:** research + design proposal (2026-07-02; plugin paths refreshed
2026-07-03).
**Goal:** make Codex CLI and Cursor use the canonical TraceDecay fact authority
(`tracedecay_fact_store_*` plus trust feedback) as their agent memory for both
**recall** (facts reach the model at the right moment) and **storage** (new
durable facts get written), instead of, or layered on top of, each agent's
native memory mechanism. Similarity and dedupe evidence must come from the
bounded verified Grafeo projection with explicit generation and coverage, not
from a host-local approximation.

Current plugin source lives under the shared `plugin/` tree: shared skills in
`plugin/skills/`, Claude commands in `plugin/commands/`, shared agents in
`plugin/agents/`, and Cursor-only surfaces in `plugin/overlays/cursor/`.

---

## 1. How Codex reads memory today

### 1.1 Native memories (experimental, **enabled on this machine**)

`~/.codex/config.toml` has:

```toml
[features]
memories = true    # experimental per `codex features list`
```

Codex's memories feature is a background extract-and-consolidate pipeline that
materializes plain-markdown files under `~/.codex/memories/` (a git repo):

| File | Role |
| --- | --- |
| `memory_summary.md` | Stage-2 consolidated "user profile + preferences + what's in memory" digest, the primary artifact injected into new sessions |
| `MEMORY.md` | Task-group organized durable entries (per-repo task groups, user preferences, reusable knowledge, failure post-mortems) with pointers into rollout summaries |
| `raw_memories.md` | Stage-1 per-thread raw memory records (thread id, cwd, rollout path, keywords) |
| `rollout_summaries/*.md` | One summary file per eligible past session (rollout) |
| `extensions/ad_hoc/` | Ad-hoc memory extension entries |

Mechanics (per [developers.openai.com/codex/memories](https://developers.openai.com/codex/memories)
and the config reference):

- **Generation** is asynchronous: after a thread has been idle
  ≥ `memories.min_rollout_idle_hours` (default 6h), Codex extracts a per-thread
  memory (`memories.extract_model`), then periodically consolidates raw
  memories into `MEMORY.md` / `memory_summary.md`
  (`memories.consolidation_model`). Short-lived/active sessions are skipped;
  secrets are redacted.
- **Recall** is controlled by `memories.use_memories` (default `true`): Codex
  injects existing memories into future sessions at startup. There is no
  per-prompt retrieval, it is session-start injection of the consolidated
  summary plus a search-over-`MEMORY.md` affordance (the summary explicitly
  tells the model to "Search `MEMORY.md` first for …").
- `memories.generate_memories` (default `true`) gates whether new threads
  become generation inputs.
- `memories.disable_on_external_context` (default **`false`**) can exclude
  threads that used MCP/web-search from memory generation. Since tracedecay's
  MCP server is active in most sessions here, native memory generation
  currently *does* consume MCP-heavy threads (both systems learn from the same
  sessions, duplication risk, see §5).
- Managed via `/memories` in the TUI and `codex debug clear-memories`.
- `[features.memories] custom_tools = true` (nested form) also exposes
  memories read/retrieval **tools** to the model, i.e. Codex is moving toward
  model-invocable memory reads, which is exactly the slot a
  `tracedecay_fact_store_search` MCP tool already occupies.

### 1.2 Other context surfaces Codex reads at session start

- **`AGENTS.md`**, project-doc mechanism, auto-loaded from repo root (and
  parent/`~/.codex/AGENTS.md` global variant). Stable, always read.
- **Skills** (`~/.codex/skills/`, plus plugin-bundled skills), frontmatter
  name/description always visible; body lazy-loaded on match.
- **Plugins** (`~/.codex/plugins/cache/<marketplace>/<name>/<version>/`),
  bundle MCP servers, skills, and **lifecycle hooks**.
- **Rules** (`~/.codex/rules/default.rules`), command prefix allow/deny rules
  only, *not* a prompt-context surface (unlike Cursor rules).

### 1.3 Codex hook surface (the interception points)

Codex hooks are stable (`codex features list` → `hooks stable true`) and are
declared in a plugin's `hooks/hooks.json` (Claude-style schema: event →
matcher → command). Events used/verified by the tracedecay plugin
(`~/.codex/plugins/cache/personal/tracedecay/0.0.23/hooks/hooks.json`, trusted
hashes recorded under `[hooks.state]` in `config.toml`):

| Event | Payload includes | Output contract | Context injection? |
| --- | --- | --- | --- |
| `SessionStart` | session id, cwd, source (`compact` for post-compaction restarts) | `hookSpecificOutput.additionalContext` | **Yes** |
| `UserPromptSubmit` | session id, cwd, **prompt text** | capture-only in TraceDecay | No |
| `SubagentStart` | session id, agent type | capture-only in TraceDecay | No |
| `PostToolUse` | tool name, command | `hookSpecificOutput.additionalContext` | **Yes** |
| `PostCompact` | rollout path / pressure boundary | daemon-owned compaction outcome | No |
| `Stop` | session id, cwd, final response metadata | capture-only in TraceDecay | No |

Codex's mounted immediate-response journey is deliberately limited to the
documented `SessionStart` and `PostToolUse` response contracts. The remaining
registered events are capture-only or pressure probes and never fabricate
context locally.

---

## 2. How Cursor reads memory today

### 2.1 Native "Memories"

- Auto-generated short rules derived from chats, produced by a **background
  sidecar model** (hybrid with agent tool-calls for explicit "remember this"),
  scoped per project, stored **server-side** on the Cursor account (not in a
  user-inspectable local file). Managed in Settings → Rules → Memories
  (review/approve/edit/delete). Requires Privacy Mode disabled; toggle is
  "Generate Memories".
- Injected into agent context automatically alongside rules. There is no
  local file, no CLI, and no hook that exposes or intercepts the memory
  read/write path. **Cursor memories are a black box: not interceptable,
  only disableable.**

### 2.2 Rules and context surfaces (the reliable injection path)

Precedence: Team Rules → Project Rules → User Rules, merged.

- **Project rules:** `.cursor/rules/*.mdc` (frontmatter `alwaysApply`,
  `globs`, `description`).
- **Plugin rules:** plugins under `~/.cursor/plugins/local/<name>/rules/*.mdc`
  are injected as always-applied workspace rules, this is how tracedecay's
  `tracedecay.mdc` rule reaches every session today.
- **`AGENTS.md`** at repo root; User Rules in settings.
- Community + Cursor-staff consensus (forum, 2026): *"`.cursor/rules` with
  `alwaysApply: true` is the most reliable way to inject context into every
  prompt today."*

### 2.3 Cursor hook surface

Hooks live in `~/.cursor/hooks.json`, project `.cursor/hooks.json`, or plugin
`hooks/hooks.json` (tracedecay uses the plugin variant, verified at
`~/.cursor/plugins/local/tracedecay/hooks/hooks.json`). Events (per
cursor.com/docs/hooks): `sessionStart`/`sessionEnd`, `preToolUse`/`postToolUse`/
`postToolUseFailure`, `subagentStart`/`subagentStop`, `beforeShellExecution`/
`afterShellExecution`, `beforeMCPExecution`/`afterMCPExecution`,
`beforeReadFile`/`afterFileEdit`, `beforeSubmitPrompt`, `preCompact`, `stop`,
`afterAgentResponse`/`afterAgentThought`, `workspaceOpen`.

Context-injection capability per event (verified against host documentation):

| Event | Injection field | Notes |
| --- | --- | --- |
| `sessionStart` | `additional_context` (+ `env`) | Documented "added to the conversation's initial system context". **Known reliability bugs** (forum reports of injected context being dropped due to a timing gap), treat as best-effort |
| `postToolUse` | `additional_context` | Works; also has reported plumbing gaps |
| `beforeSubmitPrompt` | **none**, output schema is `{continue, user_message}` only | Receives the prompt + attachments, but **cannot** add context or modify the prompt (`updated_input` silently stripped). Per-prompt recall injection is architecturally impossible in Cursor today; there is an open feature request |
| `stop` / `sessionEnd` / `afterAgentResponse` | none | Observation only, good for **storage** side-effects, not recall |
| `preCompact` | none | Observation only |

So for Cursor: **recall** may be returned as immediate daemon guidance on a
native lifecycle admission, an always-applied rule file, or model-initiated
MCP tool calls. **Storage** and transcript processing are daemon-owned work;
the hook adapter never performs them locally.

---

## 3. What TraceDecay installs today

### 3.1 `tracedecay install --agent cursor` (`crates/tracedecay-agent-hosts/src/agents/cursor.rs`)

Writes the Cursor projection of the shared plugin bundle
(`crates/tracedecay-agent-hosts/src/agents/plugin_bundle.rs::cursor_files`) to
`~/.cursor/plugins/local/tracedecay/`:

- **`mcp.json`**, stdio server `tracedecay serve` (workspace resolved from cwd)
  (all fact-store/memory/graph tools available to the model).
- **`hooks/hooks.json`**, 8 hooks: `sessionStart`, `postToolUse`,
  `afterFileEdit`, `afterShellExecution`, `preCompact`, `sessionEnd`, `stop`,
  `workspaceOpen`, each shelling to
  `tracedecay hook-cursor-*` (dispatch: `src/hook_cmd.rs`, impls:
  `src/hooks/`).
- **`rules/tracedecay.mdc`**, always-applied rule; its **Recall** bullet
  steers models to `tracedecay_message_search` / `tracedecay_fact_store_search`
  and the `project-memory` skill.
- **`skills/`**, shared model-invocable skills, excluding the
  `tracedecay-*` dispatcher skills that Cursor exposes as native commands.
- **`commands/`**. Cursor-native workflow commands from
  `plugin/overlays/cursor/commands/`.
- **`agents/`**. Cursor agent definitions from
  `plugin/overlays/cursor/agents/`.

What the hooks currently do (all fail-open):

- `sessionStart` submits its content-free native event boundary to the
  daemon-owned V2 admission route. Immediate daemon guidance is returned in
  Cursor's documented `additional_context` shape; an unavailable daemon
  returns empty context. It also sets `TRACEDECAY_PROJECT_ROOT` when a
  registered workspace is resolved.
- `afterFileEdit`, `sessionEnd`, and `stop` are capture-only native boundaries;
  their host contracts do not accept immediate context. `postToolUse`,
  `afterShellExecution`, and `workspaceOpen` remain fail-open capture-only
  commands for installed or stale projections, and unsupported native families
  produce no replay record.
- `beforeSubmitPrompt` is not installed because Cursor only accepts
  `{continue, user_message}` there; it cannot carry model context.
- `preCompact` submits only the bounded daemon compaction event. The daemon,
  not the hook process, owns any transcript, LCM, review, or indexing work.
  Cursor exposes no authenticated native summary payload, so the event is
  pressure evidence only: the daemon compacts its own canonical store and
  never accepts a host-authored summary.

### 3.2 `tracedecay install --agent codex` (`crates/tracedecay-agent-hosts/src/agents/codex.rs`)

Installs the Codex projection of the shared plugin bundle
(`crates/tracedecay-agent-hosts/src/agents/plugin_bundle.rs::codex_files`) to
`~/.codex/plugins/cache/personal/tracedecay/<version>/` plus a personal
marketplace entry (`install_codex_marketplace_entry`) and
`[plugins."tracedecay@personal"] enabled = true` in `config.toml`:

- **`.mcp.json`** (`codex_plugin_mcp`, `crates/tracedecay-agent-hosts/src/agents/codex.rs:563`), same
  stdio tracedecay server.
- **`hooks/hooks.json`** (`codex_plugin_hooks`, `crates/tracedecay-agent-hosts/src/agents/codex.rs:582`),
  `SessionStart`, `UserPromptSubmit`, `SubagentStart`,
  `PostToolUse` (matcher `Bash|apply_patch`), `PostCompact`
  (matcher `auto|manual`), and `Stop`. TraceDecay records the managed command
  hashes in `[hooks.state]`. Codex checks the plugin fingerprint separately,
  so [review the hooks after an update](USER-GUIDE.md#checking-codex-hooks-after-an-update)
  even if the commands stayed the same.
- **`skills/`**, shared skills from `plugin/skills/` plus the
  `agent-managed/` overlay.
- **No rule surface exists in Codex.** `SessionStart` and `PostToolUse` may
  return only daemon-approved `additionalContext`; `UserPromptSubmit`,
  `SubagentStart`, and `Stop` remain capture-only. **No facts are fabricated or
  injected by the hook process.**
- `PostCompact` forwards the pressure boundary to the daemon. The daemon
  ingests the rollout and compresses its durable messages through native
  summary evidence or the configured Codex app-server summarizer. Summary
  publication joins any competing temporal refresh before committing. The
  hook fails open with a warning when the daemon cannot settle the effect.

Codex transcripts (rollouts under `~/.codex/sessions/`) are ingested into the
LCM store as well (session-recall skills cover "Cursor/Codex/agent
transcripts"), so Codex sessions also feed reflection.

### 3.3 The fact store itself

- Project facts are owned by the canonical project-memory authority and are
  accessed only through exact fact-store tools. `tracedecay_memory_status` is a
  read-only authority/coverage report; it does not mutate storage.
- Similarity and dedupe candidates come from the bounded verified Grafeo
  projection and retain generation, watermark, and coverage evidence. An
  unavailable or stale projection is reported as such rather than replaced by
  a host-local approximation.
- MCP/CLI surface: exact `tracedecay_fact_store_*` tools for
  add/search/probe/related/reason/contradict/get/update/remove/list, write-time
  near-duplicate & conflict detection, secret rejection, trust calibration
  guidance; `tracedecay_fact_feedback` (helpful/unhelpful trust deltas);
  `tracedecay_memory_status`. Cross-project reads via
  the closed `project_selector.project_id` selector (read-only actions).

### 3.4 Storage loop: session_reflector

`crates/tracedecay-automation-runtime/src/automation/{runner,session_reflector,automatic_facts}.rs`:

- Scheduler-driven task (`AgentTaskKind::SessionReflector`,
  `crates/tracedecay-automation-runtime/src/automation/scheduler.rs:797`) gathers LCM session evidence, prompts an
  automation backend (`build_session_reflector_prompt`), and validates
  returned **fact candidates** against evidence citations. Each candidate must
  cite raw messages, store ids, or summary nodes, and confidence remains
  bounded by the canonical trust contract.
- Valid candidates flow directly through the agent-managed automatic-fact
  authority. The dashboard exposes outcomes, receipts, telemetry, and
  pause/disable/quarantine controls; it has no per-fact approve, reject, or
  apply authority.
- Final-V2 production profiles enable the bounded automatic loop by default.
  Explicit administration can pause or disable the loop without introducing a
  pending-proposal state.

### 3.5 Host skill inventory and deployment

Managed-skill inventory and lifecycle now run through the daemon-owned
automation surfaces: the `skill_writer` scheduler creates drafts, the CLI
(`tracedecay automation skills list`, `... view <id>`, `... approve <id>`,
`... disable <id>`, `... archive <id>`, and `... restore <id>`) and dashboard
expose inspection and lifecycle controls, and
`tracedecay automation skills install --target <host> --output <path>` exports
approved `SKILL.md` packages through the host overlay. Hosts load those
materialized files; Hermes profile skills remain Hermes-owned. This is the
current path for TraceDecay to materialize generated content into agent
surfaces on a schedule.

---

## 4. Gap analysis: "facts exist" vs "agents recall them"

| Stage | Codex | Cursor |
| --- | --- | --- |
| Facts stored | Yes: fact store (9 facts here) and LCM transcripts | same store |
| Model *can* recall | Yes: MCP `tracedecay_fact_store_search` and the skill | Yes, same |
| Model is *told* to recall | Partial: daemon-approved SessionStart/PostToolUse guidance when available; `project-memory` skill matches only when the model thinks "recall" | Partial: one Recall bullet in `tracedecay.mdc`; same skill-match dependency |
| Facts *pushed* into context | No. Hook context is index status and hints only | No |
| Automatic storage | Partial: session_reflector exists but disabled by default; skills say "add facts **only when the user asks**" (`project-memory` guardrail) | same |
| Native memory overlap | Partial: Codex memories **on** (`features.memories=true`), learning from the same threads in parallel | Unknown toggle state; server-side, uninspectable |

The delta is precisely: **nothing proactively retrieves facts at
session/prompt time**, and **nothing writes facts without an explicit user
request or a (disabled) automation run**. Recall depends entirely on the
model electing to call an MCP tool; storage depends on the user saying
"remember this."

---

## 5. Integration designs

### A. Codex session-start fact delivery through daemon admission

Codex's mounted context response is the daemon-owned `SessionStart` admission;
`UserPromptSubmit` stays capture-only and cannot become a parallel local recall
authority.

- `SessionStart`: in `codex_session_context_for_event` (`src/hooks/codex.rs`),
  after workspace status, run `FactRetriever::search`/`list` for the top-K
  high-trust project facts (e.g. K=8, `min_trust` 0.6, category-diverse,
  newest-first tiebreak) and append a compact `## Project memory` block with
  fact ids ("rate with tracedecay_fact_feedback, correct with exact fact tools
  update"). Reuse the token-budget discipline the context builders already
  have.
- Any future prompt-specific retrieval must enter the same daemon admission
  authority on a provider-supported response event; it must not revive a
  hook-local fact or hint path.
- `SubagentStart`: optionally include the same session-start block so
  subagents inherit memory.

Implementation pointers: `src/hooks/codex.rs`, `src/hooks/cursor.rs`,
`src/hooks/steering.rs`, shared helpers in `src/hooks/mod.rs`, and the verified
memory-similarity application port. Analytics still flow through
`record_hint_analytics` so injection quality is measurable. No plugin schema
change; hook hashes change, so users re-trust via `/hooks` (already documented
in the Codex plugin README).

### B. Rejected: hook-local Cursor injection and materialized memory

Per-prompt injection is impossible in Cursor (§2.3). Do not compensate with
hook-local transcript reads, fact retrieval, or generated rules: native Cursor
events submit to daemon-owned V2 admission, and the hook process must return
the host's fail-open response when that admission is unavailable.

### C. Rule/skill text: make storage proactive

Today `project-memory`'s guardrail says add facts "**only when the
user asks**", the opposite of agent-memory behavior. Change the instruction
(rule Recall bullet in `plugin/rules/tracedecay.mdc` + the
`plugin/skills/project-memory/SKILL.md` skill, shared across every host) to:

- *Recall:* "before starting non-trivial work, search `tracedecay_fact_store_search`
  for prior decisions" (currently phrased as fallback, not default).
- *Storage:* "when you learn a durable preference, decision, or pitfall
  (user corrections especially), store it with `tracedecay_fact_store_add` with
  calibrated trust", the add-path already defends against junk
  (near_duplicate / possible_conflict / secret rejection, §3.3).

This mirrors Cursor's hybrid design (sidecar + tool calls), with the tool-call
half pointed at TraceDecay.

### D. Enable the reflection loop (sidecar-equivalent storage)

session_reflector is the background sidecar analog: daemon-owned transcript
processing → evidence-cited fact operations → model-managed apply policy →
store, with dashboard inspection/telemetry. The work is activation, not
construction:

- Surface a one-command enable (`tracedecay automation enable
  session-reflector`) that picks a backend and uses model-managed memory apply
  defaults; document the explicit dashboard-review mode for high-risk rollout.
- Wire a nudge into `doctor`/`memory_status` when transcripts accumulate but
  automation is disabled ("N sessions ingested, 0 reflected").

Pointers: `crates/tracedecay-automation-runtime/src/automation/config.rs` (defaults/validation),
`crates/tracedecay-automation-runtime/src/automation/runner/session_reflector.rs::run_session_reflector_with_backend_and_retrieval_for_retained_settlement`,
dashboard curation UI (concurrent work in `dashboard/`, coordinate, don't
touch).

### E. Codex-native-memory coexistence policy

With `features.memories = true`, Codex builds a parallel memory in
`~/.codex/memories/` from the same sessions. Options:

1. **Coexist (default, zero change):** native memories keep user-level
   cross-repo profile; fact store owns per-project durable facts. Acceptable
   but two sources of truth drift.
2. **Prefer TraceDecay:** recommend `memories.use_memories = false` (stop
   injection, keep generation) or `features.memories = false` in install
   docs/doctor output once design A ships. A's injection replaces it with
   curated, trust-scored, per-project recall. Do **not** silently edit the
   user's `config.toml`; make it a doctor suggestion.
3. **Harvest:** one-way import of `~/.codex/memories/raw_memories.md` +
   `rollout_summaries/*.md` as candidate evidence for the automatic fact
   authority. Candidates still pass the same policy, privacy, and canonical
   validation as live reflection before direct application or quarantine; no
   pending proposal or per-fact approval state is created.

For Cursor: native Memories can't be intercepted or exported; the only lever
is the Settings toggle. If a daemon-owned memory workflow is adopted, recommend
users disable "Generate Memories" to keep one memory system (document in
`KIRO-INTEGRATION.md`-style agent doc; can't be automated).

### F. Materialized `AGENTS.md` / memory-file generation

Scheduled materialization of facts into files agents read natively without
any tool call: a `## Memory (generated by tracedecay)` fenced section in repo
`AGENTS.md`, or a `~/.codex/memories/extensions/tracedecay/` entry (Codex
reads the memories dir natively when the feature is on). Compared to B2 this
reaches *every* agent (Claude, Gemini, etc., `crates/tracedecay-agent-hosts/src/agents/` has 15
integrations) via one artifact, but it edits user/repo-owned files (needs
fenced-section ownership, `.gitignore` questions, merge conflicts) and its
freshness is only as good as the schedule. Recommend only as the
generalization step after A to C prove out, implemented as an automation task
alongside D and reusing the managed-file conventions from the skill overlay.

### Non-options investigated and rejected

- **Cursor `beforeSubmitPrompt` recall injection**, output schema is
  `{continue, user_message}` only; `updated_input`/`additional_context` are
  silently stripped (confirmed by Cursor staff on the forum; open feature
  request). Revisit if Cursor ships the field.
- **Rewriting the user prompt via `user_message`**, `user_message` is a
  user-facing notice, not model context; abusing it shows UI noise.
- **Intercepting Cursor native Memories**, server-side, no local artifact,
  no hook. Only the on/off toggle exists.
- **Codex `notify` mechanism**, fire-and-forget desktop notification hook;
  no context channel.

---

## 6. Historical recommended sequence

1. **A** (daemon-owned memory and recovery work), preserve the daemon as the
   sole authority; hooks may only submit bounded native admissions.
2. **C** (proactive storage wording), update user-facing rule and skill text
   without introducing a hook-local persistence path.
3. **D** (reflector enablement UX), config/doctor/dashboard nudge.
4. **E** (coexistence policy + optional Codex-memories harvest importer).
5. **F** (generalized AGENTS.md materialization across all 15 agent
   integrations), only if A to C leave recall gaps for agents without hook
   surfaces.
