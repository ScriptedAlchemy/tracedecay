#!/usr/bin/env bash
# TraceDecay agent-adoption eval runner.
#
# Drives real headless Claude Code and/or Codex agents against a small indexed
# fixture project and captures each agent's full tool-call stream for grading by
# grade.py. The calls show whether agents use native grep or tracedecay tools
# and whether they rate facts, without asking an offline classifier to infer it.
#
# Live agent invocations cost tokens, so they are gated: fixtures are always
# built, but agents only run when TRACEDECAY_AGENT_EVALS=1. Without it the script
# performs a dry run (sets up fixtures, prints the exact commands, grades nothing
# live) so you can inspect the harness for free.
#
# Store and host isolation: the graph, host HOME/config, and candidate plugin
# install all live under the throwaway work dir. Authentication is copied from
# the real profile with read-only permissions; the real profile is never loaded
# or mutated by an eval agent.
#
# Usage:
#   evals/agent_adoption/run.sh                       # dry run (safe, free)
#   TRACEDECAY_AGENT_EVALS=1 evals/agent_adoption/run.sh
#   TRACEDECAY_AGENT_EVALS=1 HOSTS=claude \
#     SCENARIOS="explore_reserve_stock recall_discount_decision feedback_currency" \
#     evals/agent_adoption/run.sh          # smoke: 3 scenarios, one host
#
# Env knobs:
#   HOSTS                space-separated: "claude", "codex", or "claude codex" (default: claude)
#   SCENARIOS            space-separated scenario ids to run (default: all active)
#   EVAL_INCLUDE_DEFERRED=1   also run scenarios with status="deferred"
#   EVAL_INCLUDE_BASELINE=1   also run the held-out product-effectiveness cohort
#   CLAUDE_MODELS        space-separated Claude matrix (default: opus sonnet)
#   CODEX_MODELS         space-separated Codex matrix (default: gpt-5.6-sol)
#   CODEX_REASONING_EFFORT Codex reasoning effort (default: medium)
#   CODEX_FEATURES       space-separated Codex [features] to enable in the eval
#                        profile, e.g. "code_mode code_mode_tool_search"
#   CODEX_SERVE_EXTRA_ARGS extra `tracedecay serve` args for the Codex plugin's
#                        graph server, e.g. "--full-tool-list"
#   CODEX_KEEP_ROLLOUTS=1 keep Codex session rollouts under the work dir; they
#                        hold the code-mode `exec` source the event stream omits
#   SCENARIO_TIMEOUT     per scenario wall-clock seconds (default: 240)
#   REPS                 repetitions per scenario x host x model x condition cell
#                        (default: 1; >1 suffixes transcripts with __r<N>)
#   PARALLEL             concurrent live agent runs (default: 1); runs are
#                        read-only against shared fixtures, so this is safe
#   REPEATED_QUERY_HINTS on|off: the eval profile's repeated-query hint setting
#                        (default: off); on suffixes transcripts with __qhints
#   TRACEDECAY_BIN       prebuilt tracedecay binary to run instead of the Bazel
#                        build (default: bazel build --config=release
#                        //crates/tracedecay-cli:tracedecay)
#   TRACEDECAY_STANDALONE  Effect MCP command before <checkout> --mcp
#                         (default: node plugin/t3/standalone.mjs)
#   TRACEDECAY_EVAL_BAZEL_CONFIG  Bazel config for that build (default: release;
#                        dist builds the exact release bytes)
#   EVAL_OUT            directory to also copy scoreboard.json + report.md into
#   LEARNED_SKILL_WORKFLOW  run only learned_skills/<workflow>'s held-out scenarios,
#                        once per skill variant, on the full condition
#   LEARNED_SKILL_VARIANTS  variants to compare (default: none generated manual)
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
source "$here/claude_tools.sh"
EVAL_SCENARIOS_DIR="$(cd "${EVAL_SCENARIOS_DIR:-$here/scenarios}" && pwd)"
export EVAL_SCENARIOS_DIR

HOSTS="${HOSTS:-claude}"
CLAUDE_MODELS="${CLAUDE_MODELS:-opus sonnet}"
CODEX_MODELS="${CODEX_MODELS:-gpt-5.6-sol}"
CODEX_REASONING_EFFORT="${CODEX_REASONING_EFFORT:-medium}"
CODEX_FEATURES="${CODEX_FEATURES:-}"
CODEX_SERVE_EXTRA_ARGS="${CODEX_SERVE_EXTRA_ARGS:-}"
CODEX_EPHEMERAL=(--ephemeral)
[[ "${CODEX_KEEP_ROLLOUTS:-}" == 1 ]] && CODEX_EPHEMERAL=()
SCENARIO_TIMEOUT="${SCENARIO_TIMEOUT:-240}"
REPS="${REPS:-1}"
PARALLEL="${PARALLEL:-1}"
for knob in REPS PARALLEL; do
  [[ "${!knob}" =~ ^[1-9][0-9]*$ ]] || { echo "error: $knob must be a positive integer" >&2; exit 2; }
done
REPEATED_QUERY_HINTS="${REPEATED_QUERY_HINTS:-off}"
[[ "$REPEATED_QUERY_HINTS" == on || "$REPEATED_QUERY_HINTS" == off ]] ||
  { echo "error: REPEATED_QUERY_HINTS must be on or off" >&2; exit 2; }

# Ablation matrix. Default is "full" only (all discovery channels on) to keep
# cost bounded, each extra condition multiplies the number of live agent runs.
# Opt in with e.g. CHANNELS="native bare" or "full no-hints". See the README.
CHANNELS="${CHANNELS:-full}"
KNOWN_CONDITIONS="native bare full no-hints no-skills cli-only"
for c in $CHANNELS; do
  case " $KNOWN_CONDITIONS " in
    *" $c "*) : ;;
    *) echo "error: unknown CHANNELS condition '$c' (allowed: $KNOWN_CONDITIONS)" >&2; exit 2 ;;
  esac
done

LEARNED_SKILL_WORKFLOW="${LEARNED_SKILL_WORKFLOW:-}"
LEARNED_SKILL_VARIANTS="${LEARNED_SKILL_VARIANTS:-none generated manual}"
if [[ -n "$LEARNED_SKILL_WORKFLOW" ]]; then
  if [[ ! "$LEARNED_SKILL_WORKFLOW" =~ ^[a-z0-9_]+$ || ! -d "$here/learned_skills/$LEARNED_SKILL_WORKFLOW" ]]; then
    echo "error: unknown LEARNED_SKILL_WORKFLOW '$LEARNED_SKILL_WORKFLOW'" >&2; exit 2
  fi
  for v in $LEARNED_SKILL_VARIANTS; do
    case "$v" in none|generated|manual) : ;;
      *) echo "error: unknown learned-skill variant '$v' (allowed: none generated manual)" >&2; exit 2 ;;
    esac
  done
  # The skill variant is the only independent variable; ablations would
  # multiply runs without adding a comparison.
  CHANNELS="full"
fi

# Fixed steering string used for the hermetic ablation conditions. It replaces
# the user's ambient ~/.claude/CLAUDE.md (unreachable from the throwaway HOME)
# so steering is held constant across no-hints/no-skills
# instead of varying with whatever global memory the operator happens to run.
STEER_TEXT="This repository has indexed code-relationship evidence available. Choose tools according to the evidence the task requires."

live=0
if [[ "${TRACEDECAY_AGENT_EVALS:-}" == "1" ]]; then live=1; fi
if [[ "${EVAL_INCLUDE_BASELINE:-0}" == "1" && -z "${TRACEDECAY_BIN:-}" ]]; then
  echo "error: product-effectiveness evals require an explicit shipping TRACEDECAY_BIN" >&2
  exit 2
fi

# Live and dry runs both use the shipping Bazel binary built from this checkout
# (scripts/build-eval-binary.sh). TRACEDECAY_BIN selects an already-built
# artifact, such as a release binary, and must exist. A failed build exits;
# no PATH or older-build fallback exists.
TD="$("$repo_root/scripts/build-eval-binary.sh")" || exit 2

# Reject scenario prompts that name tracedecay, MCP, a tool, or a skill before
# building fixtures or calling a model.
echo "linting scenario prompts for neutrality..."
if ! python3 "$here/grade.py" --lint-only --scenarios "$EVAL_SCENARIOS_DIR"; then
  echo "abort: scenario prompts failed the neutrality lint (see above)." >&2
  exit 3
fi

# Hint-signature drift guard: channel attribution mirrors distinctive fragments
# of crates/tracedecay-policy/src/intent_catalog.rs. If that wording
# drifted and the mirror did not, a live run would silently misclassify
# hint-driven adoptions as steering, so fail fast here, before building
# fixtures or spending a token. Skips cleanly when run from a published package
# without the Rust source tree.
echo "checking hint signatures against intent_catalog.rs..."
if ! python3 "$here/grade.py" --check-hints; then
  echo "abort: hint signatures drifted from crates/tracedecay-policy/src/intent_catalog.rs (see above)." >&2
  exit 3
fi

# Fixture initialization is daemon-brokered: the daemon owns the code-index
# scheduler. Re-enter the runner under the repository's bounded isolated-daemon
# harness so fixture init and every agent tool call share one private profile
# and socket. TRACEDECAY_BIN pins the child invocation to the same candidate
# binary that owns the daemon.
export TRACEDECAY_DISABLE_GLOBAL_DB=1
if [[ "${TRACEDECAY_AGENT_EVAL_ISOLATED:-}" != "1" ]]; then
  # Preserve only explicit read-only auth sources before changing HOME. The
  # daemon must not discover the operator's host transcripts or configuration.
  export AGENT_EVAL_CODEX_AUTH_SOURCE="${CODEX_HOME:-$HOME/.codex}"
  export AGENT_EVAL_CLAUDE_AUTH_SOURCE="${REAL_CLAUDE_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}}"
  eval_home="$(mktemp -d "${TMPDIR:-/tmp}/agent-eval-home.XXXXXX")"
  trap 'rm -rf "$eval_home"' EXIT
  mkdir -p "$eval_home/home" "$eval_home/workspace" "$eval_home/tmp"
  export HOME="$eval_home/home"
  export XDG_CONFIG_HOME="$HOME/.config"
  export XDG_DATA_HOME="$HOME/.local/share"
  export XDG_CACHE_HOME="$HOME/.cache"
  export XDG_STATE_HOME="$HOME/.local/state"
  export CODEX_HOME="$HOME/.codex"
  export CLAUDE_CONFIG_DIR="$HOME/.claude"
  export TMPDIR="$eval_home/tmp"
  # Keep report/fixture artifacts outside the disposable authority home.
  export AGENT_EVAL_ARTIFACT_TMP="${AGENT_EVAL_ARTIFACT_TMP:-/tmp}"
  (
    cd "$eval_home/workspace"
    "$repo_root/scripts/with-isolated-tracedecay-daemon.sh" \
      --bin "$TD" \
      --ready-timeout 60 \
      --stop-timeout 10 \
      --lifecycle-label "agent-adoption eval daemon" \
      -- env TRACEDECAY_AGENT_EVAL_ISOLATED=1 AGENT_EVAL_ISOLATION_ROOT="$eval_home" \
        TRACEDECAY_BIN="$TD" "$here/run.sh" "$@"
  )
  exit $?
fi
# Re-entry is valid only with the exact paths established by this runner. A
# preconfigured flag alone must not suppress host/profile isolation.
if [[ -z "${AGENT_EVAL_ISOLATION_ROOT:-}" ||
      "$HOME" != "$AGENT_EVAL_ISOLATION_ROOT/home" ||
      "$PWD" != "$AGENT_EVAL_ISOLATION_ROOT/workspace" ||
      "$TMPDIR" != "$AGENT_EVAL_ISOLATION_ROOT/tmp" ||
      "$XDG_CONFIG_HOME" != "$HOME/.config" ||
      "$XDG_DATA_HOME" != "$HOME/.local/share" ||
      "$XDG_CACHE_HOME" != "$HOME/.cache" ||
      "$XDG_STATE_HOME" != "$HOME/.local/state" ||
      "$CODEX_HOME" != "$HOME/.codex" ||
      "$CLAUDE_CONFIG_DIR" != "$HOME/.claude" ||
      "${TRACEDECAY_DATA_DIR:-}" != "$TMPDIR/"*/profile ||
      "${TRACEDECAY_DAEMON_SOCKET:-}" != "$TMPDIR/"*/daemon.sock ]]; then
  echo "error: evaluator isolation re-entry paths do not match" >&2
  exit 2
fi

# ---- work dir + hermetic host state ---------------------------------------- #
work="$(mktemp -d "${AGENT_EVAL_ARTIFACT_TMP:-${TMPDIR:-/tmp}}/agent-evals.XXXXXX")"
run_dir="$work/run"
mkdir -p "$run_dir"
# Host installers and agent shells find `tracedecay` by name, and a candidate
# binary named otherwise would lose to the operator's installed one.
mkdir -p "$work/bin"
ln -s "$TD" "$work/bin/tracedecay"
EVAL_PATH="$work/bin:$PATH"

REAL_HOME="${HOME:?HOME must be set}"
REAL_CODEX_HOME="${AGENT_EVAL_CODEX_AUTH_SOURCE:-${CODEX_HOME:-$REAL_HOME/.codex}}"
REAL_CLAUDE_CONFIG="${AGENT_EVAL_CLAUDE_AUTH_SOURCE:-${CLAUDE_CONFIG_DIR:-$REAL_HOME/.claude}}"
CODEX_EVAL_HOME="$work/host-homes/codex"
CODEX_EVAL_CONFIG="$CODEX_EVAL_HOME/.codex"
CLAUDE_EVAL_HOME="$work/host-homes/claude"
CLAUDE_EVAL_CONFIG="$CLAUDE_EVAL_HOME/.claude"
mkdir -p "$CODEX_EVAL_CONFIG" "$CLAUDE_EVAL_CONFIG"

copy_auth_readonly() {
  local src="$1" dest="$2"
  [[ -f "$src" ]] || return 0
  python3 "$repo_root/evals/codex_auth_fresh.py" "$src" || exit 2
  cp "$src" "$dest"
  chmod 400 "$dest"
}

# Endpoint-profile auth lives in settings.json `env`; see carry_claude_profile.py.
copy_claude_endpoint_profile() {
  python3 "$here/carry_claude_profile.py" "$1" "$2"
}

scrub_auth_copies() {
  # $CODEX_HOME is the isolated daemon's (pinned by the re-entry check), where
  # learned-skill generation puts the writer's auth.
  rm -f "$CODEX_EVAL_CONFIG/auth.json" "$CODEX_HOME/auth.json"
  rm -f "$work"/host-homes/claude*/.claude/settings.json
}
trap scrub_auth_copies EXIT
trap 'exit 130' INT TERM HUP

# Learned-skill variants: each gets its own Claude HOME so concurrent runs
# cannot see another variant's skill. The skill lands where production
# materialization puts it: the host user skill dir, $HOME/.claude/skills/<slug>/.
declare -A VARIANT_HOME=() VARIANT_SKILL=()
ACTIVE_VARIANTS=""
prepare_learned_variants() {
  local pack="$here/learned_skills/$LEARNED_SKILL_WORKFLOW" v home skill_md slug
  for v in $LEARNED_SKILL_VARIANTS; do
    skill_md=""
    if [[ "$v" != "none" ]]; then
      skill_md="$(compgen -G "$pack/$v/*/SKILL.md" | head -1 || true)"
      if [[ -z "$skill_md" ]]; then
        echo "skip variant $v: no learned_skills/$LEARNED_SKILL_WORKFLOW/$v/<slug>/SKILL.md" \
          "(generate it with evals/agent_adoption/generate_learned_skill.sh $LEARNED_SKILL_WORKFLOW)"
        continue
      fi
    fi
    home="$work/host-homes/claude-v-$v"
    mkdir -p "$home/.claude"
    slug=""
    if [[ -n "$skill_md" ]]; then
      slug="$(basename "$(dirname "$skill_md")")"
      mkdir -p "$home/.claude/skills/$slug"
      cp "$skill_md" "$home/.claude/skills/$slug/SKILL.md"
    fi
    VARIANT_HOME[$v]="$home"
    VARIANT_SKILL[$v]="$slug"
    ACTIVE_VARIANTS+=" $v"
  done
}
[[ -n "$LEARNED_SKILL_WORKFLOW" ]] && prepare_learned_variants

prepare_host_profiles() {
  # Candidate assets install only into the throwaway Codex profile. Auth is
  # copied afterward so install/update code cannot touch the real credential.
  if [[ " $HOSTS " == *" codex "* ]]; then
    HOME="$CODEX_EVAL_HOME" CODEX_HOME="$CODEX_EVAL_CONFIG" PATH="$EVAL_PATH" \
      "$TD" install --agent codex >"$work/codex-install.log" 2>&1
    HOME="$CODEX_EVAL_HOME" CODEX_HOME="$CODEX_EVAL_CONFIG" PATH="$EVAL_PATH" \
      codex plugin add tracedecay@personal --json \
      >>"$work/codex-install.log" 2>&1
    # Codex starts plugin MCP servers with a minimal environment. Without these
    # names `serve` looks for a daemon under the throwaway HOME, fails, and
    # Codex drops the graph server without a transcript error.
    CODEX_SERVE_EXTRA_ARGS="$CODEX_SERVE_EXTRA_ARGS" python3 -c 'import json, os, sys
names = ["TRACEDECAY_DATA_DIR", "TRACEDECAY_DAEMON_SOCKET", "TRACEDECAY_GLOBAL_DB", "TRACEDECAY_DISABLE_GLOBAL_DB"]
extra = os.environ["CODEX_SERVE_EXTRA_ARGS"].split()
for path in sys.argv[1:]:
    config = json.load(open(path))
    for server in config["mcpServers"].values():
        server["env_vars"] = names
        if "serve" in server.get("args", []):
            server["args"] += extra
    json.dump(config, open(path, "w"), indent=2)' "$CODEX_EVAL_CONFIG"/plugins/cache/*/tracedecay/*/.mcp.json
    if [[ -n "$CODEX_FEATURES" ]]; then
      { echo; echo "[features]"; for f in $CODEX_FEATURES; do echo "$f = true"; done; } \
        >>"$CODEX_EVAL_CONFIG/config.toml"
    fi
    python3 -c 'import os, re, sys
candidate = os.path.realpath(sys.argv[1])
launched = {path for config in sys.argv[2:]
            for path in re.findall(r"/[^\s\x27\"]*/tracedecay(?=[\s\x27\"])", open(config).read())}
stray = sorted(path for path in launched if os.path.realpath(path) != candidate)
sys.exit(f"abort: the Codex plugin launches {stray}, not the candidate {candidate}" if stray or not launched else 0)' \
      "$TD" "$CODEX_EVAL_CONFIG"/plugins/cache/*/tracedecay/*/{.mcp.json,hooks/hooks.json}
    copy_auth_readonly "$REAL_CODEX_HOME/auth.json" "$CODEX_EVAL_CONFIG/auth.json"
  fi
  if [[ " $HOSTS " == *" claude "* ]]; then
    # A copied OAuth login shares its refresh token with the real profile, so
    # an eval refresh would sign the real profile out. Claude runs authenticate
    # with a `claude setup-token` grant or a carried endpoint profile instead.
    if [[ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" && -f "$REAL_CLAUDE_CONFIG/.claude_code_oauth_token" ]]; then
      CLAUDE_CODE_OAUTH_TOKEN="$(<"$REAL_CLAUDE_CONFIG/.claude_code_oauth_token")"
      export CLAUDE_CODE_OAUTH_TOKEN
    fi
    local d
    for d in "$work"/host-homes/claude*/.claude; do
      copy_claude_endpoint_profile "$REAL_CLAUDE_CONFIG/settings.json" "$d/settings.json"
    done
    if [[ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}" ]] &&
       ! grep -qs -e ANTHROPIC_API_KEY -e ANTHROPIC_AUTH_TOKEN "$CLAUDE_EVAL_CONFIG/settings.json"; then
      echo "abort: no Claude credential for the eval. Save a \`claude setup-token\` grant as" \
        "$REAL_CLAUDE_CONFIG/.claude_code_oauth_token or export CLAUDE_CODE_OAUTH_TOKEN." >&2
      exit 5
    fi
  fi
}

if [[ "$live" == "1" && -z "${LEARNED_SKILL_GENERATE:-}" ]]; then
  prepare_host_profiles
fi
echo "work dir:     $work"
echo "run dir:      $run_dir"
echo "tracedecay:   $TD ($("$TD" --version 2>/dev/null | head -1))"
echo "hosts:        $HOSTS   live=$live"
echo "channels:     $CHANNELS"
echo "query hints:  $REPEATED_QUERY_HINTS"
if [[ -n "$LEARNED_SKILL_WORKFLOW" ]]; then
  echo "learned:      $LEARNED_SKILL_WORKFLOW variants=[${ACTIVE_VARIANTS# }]"
fi

# ---- build fixtures -------------------------------------------------------- #
gitc() { git -C "$1" -c user.email=eval@tracedecay -c user.name=eval "${@:2}"; }

build_fixture() {
  # $1 = dest dir, $2 = "broken" to plant the type error, $3 = "history" to seed
  # a small multi-branch git history with a merge (for git-tier scenarios).
  local dest="$1" variant="${2:-clean}" history="${3:-}"
  cp -R "$here/fixture" "$dest"
  if [[ "$variant" == "broken" ]]; then
    cp "$here/fixture_broken/orders.rs" "$dest/src/orders.rs"
  fi
  git -C "$dest" init -q
  gitc "$dest" add -A >/dev/null 2>&1 || true
  gitc "$dest" commit -qm "init: orders fixture" >/dev/null 2>&1 || true

  if [[ "$history" == "history" ]]; then
    # Seed 3-4 commits across 2 branches with a real (--no-ff) merge so
    # branch_list / branch_diff / commit_context / diff_context have something
    # to grade. Branch and main touch DIFFERENT files so the merge is clean.
    local base
    base="$(git -C "$dest" symbolic-ref --short HEAD 2>/dev/null || echo master)"
    gitc "$dest" checkout -q -b feature/pricing-notes
    printf '\n// Reviewed 2026-06: discount cap origin is the pricing review.\n' >> "$dest/src/discount.rs"
    gitc "$dest" commit -qam "docs: annotate discount cap origin" >/dev/null 2>&1 || true
    printf '# Pricing notes\n\nDiscounts are capped at 25%% per the 2026-06 review.\n' > "$dest/NOTES.md"
    gitc "$dest" add -A >/dev/null 2>&1 || true
    gitc "$dest" commit -qm "docs: add pricing NOTES" >/dev/null 2>&1 || true
    gitc "$dest" checkout -q "$base"
    printf '# Changelog\n\n- init: orders fixture\n' > "$dest/CHANGELOG.md"
    gitc "$dest" add -A >/dev/null 2>&1 || true
    gitc "$dest" commit -qm "chore: start changelog" >/dev/null 2>&1 || true
    gitc "$dest" merge --no-ff -q -m "merge: pricing notes into $base" feature/pricing-notes >/dev/null 2>&1 || true
  fi

  ( cd "$dest" && "$TD" init >/dev/null 2>&1 )
}

fixture_main="$work/fixture-main"
fixture_broken="$work/fixture-broken"
fixture_pr_review="$work/fixture-pr-review"
setup_started_ns="$(python3 -c 'import time; print(time.monotonic_ns())')"
echo "indexing fixture-main (with seeded git history)..."
build_fixture "$fixture_main" clean history
if [[ -n "${LEARNED_SKILL_GENERATE:-}" ]]; then
  source "$here/generate_learned_skill.sh"
  exit 0
fi
echo "indexing fixture-broken..."
build_fixture "$fixture_broken" broken
echo "indexing fixture-pr-review (contract change and preserved module move)..."
python3 "$here/pr_review_fixture.py" "$fixture_pr_review"
( cd "$fixture_pr_review" && "$TD" init >/dev/null 2>&1 )
fixture_pr_review_base="$(git -C "$fixture_pr_review" rev-parse main)"
fixture_pr_review_head="$(git -C "$fixture_pr_review" rev-parse HEAD)"

fixture_dir_for() {
  case "$1" in
    broken) echo "$fixture_broken" ;;
    pr-review) echo "$fixture_pr_review" ;;
    *) echo "$fixture_main" ;;
  esac
}

# ---- seed facts (scoped to fixture-main project) --------------------------- #
seed_fact() {
  # $1 = content ; echoes canonical fact_id (fact.v1....), or fails the run
  # with the CLI's own error so no scenario grades against a missing fact.
  local out
  out="$(cd "$fixture_main" && "$TD" tool fact_store_add \
      --content "$1" --category decision --trust 0.9 --format json)" || {
    echo "error: fact_store_add failed while seeding facts" >&2
    return 1
  }
  printf '%s' "$out" | python3 -c 'import json,sys
raw = sys.stdin.read()
try:
    print(json.loads(raw)["outcome"]["value"]["payload"]["result"]["commit"]["fact_id"])
except (ValueError, KeyError, TypeError):
    sys.exit("error: fact_store_add committed no fact_id:\n" + raw)'
}
echo "seeding facts..."
discount_id="$(seed_fact "The 2026-06 pricing review decided that order discounts are capped at 25 percent for all orders; apply_discount clamps anything larger than the 25 percent cap.")"
currency_id="$(seed_fact "Order totals are always denominated in USD cents. Multi-currency support was explicitly rejected in the 2026-05 architecture review, so every total is USD.")"
python3 -c 'import json,sys; print(json.dumps({"discount_fact_id": sys.argv[1], "currency_fact_id": sys.argv[2]}))' \
  "$discount_id" "$currency_id" > "$run_dir/seeded_facts.json"
echo "  discount_fact_id=$discount_id currency_fact_id=$currency_id"

# Each serve session reads this profile setting when it starts, so it must be
# set before any agent launches. The write goes through the configuration
# tool's revision CAS for this isolated profile; the readback proves it took.
enable_repeated_query_hints() {
  local key="user.repeated_query_hints.v1" get_args
  get_args="{\"key\":\"$key\",\"format\":\"json\"}"
  (cd "$fixture_main" && "$TD" tool configuration_get --args "$get_args") \
    >"$work/query-hints-before.json" || return 1
  python3 - "$TRACEDECAY_DATA_DIR/profile-identity.json" "$work/query-hints-before.json" "$key" \
    >"$work/query-hints-set.json" <<'PY' || return 1
import json, sys
profile_id = json.load(open(sys.argv[1]))["profile_id"]
current = json.load(open(sys.argv[2]))["outcome"]["value"]["payload"]
print(json.dumps({
    "layer": {"kind": "user_profile", "profile_id": profile_id},
    "key": sys.argv[3],
    "format": "json",
    "value": {"kind": "boolean", "value": True},
    "expected_revision": current["revision_id"],
    "idempotency_key": "configuration.idempotency.agent-eval.query-hints.on",
}))
PY
  (cd "$fixture_main" && "$TD" tool configuration_set --args "@$work/query-hints-set.json") \
    >"$work/query-hints-set.log" || return 1
  (cd "$fixture_main" && "$TD" tool configuration_get --args "$get_args") |
    python3 -c 'import json, sys
value = json.load(sys.stdin)["outcome"]["value"]["payload"]["effective_value"]
sys.exit(value != {"kind": "boolean", "value": True})'
}
if [[ "$REPEATED_QUERY_HINTS" == on ]]; then
  echo "enabling repeated-query hints for the eval profile..."
  if ! enable_repeated_query_hints; then
    echo "abort: could not enable user.repeated_query_hints.v1 (see $work/query-hints-*)" >&2
    exit 4
  fi
fi

setup_elapsed_ms=$(( ($(python3 -c 'import time; print(time.monotonic_ns())') - setup_started_ns) / 1000000 ))
git_sha="$(git -C "$repo_root" rev-parse HEAD 2>/dev/null || echo unknown)"
binary_path_json="$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$TD")"
binary_sha256="$(python3 - "$TD" <<'PY'
import hashlib, sys
digest = hashlib.sha256()
with open(sys.argv[1], "rb") as binary:
    for chunk in iter(lambda: binary.read(1 << 20), b""):
        digest.update(chunk)
print(digest.hexdigest())
PY
)"
binary_version="$("$TD" --version 2>/dev/null | head -1 | tr -d '\n')"
fixture_digest() {
  python3 - "$1" <<'PY'
import hashlib, os, sys
root = sys.argv[1]
digest = hashlib.sha256()
for base, dirs, files in os.walk(root):
    dirs[:] = sorted(d for d in dirs if d != ".git")
    for name in sorted(files):
        path = os.path.join(base, name)
        relative = os.path.relpath(path, root).replace(os.sep, "/")
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        with open(path, "rb") as contents:
            for chunk in iter(lambda: contents.read(1 << 20), b""):
                digest.update(chunk)
print(digest.hexdigest())
PY
}
fixture_main_sha256="$(fixture_digest "$fixture_main")"
fixture_broken_sha256="$(fixture_digest "$fixture_broken")"
fixture_pr_review_sha256="$(fixture_digest "$fixture_pr_review")"
cat > "$run_dir/meta.json" <<JSON
{
  "git_sha": "$git_sha",
  "binary_path": $binary_path_json,
  "binary_sha256": "$binary_sha256",
  "binary_version": "$binary_version",
  "fixture_sha256": "$fixture_main_sha256",
  "fixture_hashes": {"main": "$fixture_main_sha256", "broken": "$fixture_broken_sha256", "pr-review": "$fixture_pr_review_sha256"},
  "fixture_comparisons": {"pr-review": {"base": "$fixture_pr_review_base", "head": "$fixture_pr_review_head"}},
  "fixture_setup_elapsed_ms": $setup_elapsed_ms,
  "hosts": {"claude": {"models": "$CLAUDE_MODELS"}, "codex": {"models": "$CODEX_MODELS"}},
  "channels": "$CHANNELS",
  "selected_scenarios": "${SCENARIOS:-all-active}",
  "repetitions": $REPS,
  "codex_reasoning_effort": "$CODEX_REASONING_EFFORT",
  "scenario_timeout_s": $SCENARIO_TIMEOUT,
  "repeated_query_hints": "$REPEATED_QUERY_HINTS",
  "work_dir": "$work"
}
JSON

# ---- ablation provisioning ------------------------------------------------- #
# Channel isolation is hard because a globally-installed plugin bundles hooks
# (hints) + skills + MCP together. To ablate ONE channel we build a hermetic,
# componentized copy of the plugin per condition and load ONLY it inside a
# throwaway HOME, so global hooks/skills/CLAUDE.md cannot leak in. Descriptions (MCP) are held constant across every condition via a
# fixed --mcp-config + --strict-mcp-config.
#
# Condition -> channels:
#   native    no MCP, plugin, hooks, skills, or TraceDecay CLI access
#   bare      MCP descriptions only; no hooks, skills, or steering
#   full      hooks ON  | skills ON  | steering=plugin    (candidate plugin, hermetic profile)
#   no-hints  hooks OFF | skills ON  | steering=fixed     (isolates skill/description efficacy)
#   no-skills hooks ON  | skills OFF | steering=fixed     (isolates hint/description efficacy)
#   bare      hooks OFF | skills OFF | steering=none       (pure MCP-description/unprompted)
#   cli-only  hooks OFF | skills ON  | MCP OFF              (supported shell fallback)
plugin_src="$repo_root/plugin"
empty_mcp_cfg="$work/empty-mcp.json"
printf '%s\n' '{"mcpServers":{}}' > "$empty_mcp_cfg"
have_plugin=0
if [[ -d "$plugin_src/.claude-plugin" ]]; then
  have_plugin=1
  # Each Effect server is bound to the fixture used in that host session.
  python3 - "$repo_root/plugin/t3/standalone.mjs" "$TD" "$work" \
    "$fixture_main" "$fixture_broken" "$fixture_pr_review" <<'PY'
import json
import os
from pathlib import Path
import shlex
import sys

entry, binary, work, *fixtures = sys.argv[1:]
override = os.environ.get("TRACEDECAY_STANDALONE")
standalone = shlex.split(override) if override is not None else ["node", entry]
if not standalone:
    sys.exit("TRACEDECAY_STANDALONE must name an executable")
command, *args = standalone
addon = os.environ.get("TRACEDECAY_ENGINE_ADDON")
environment = {"TRACEDECAY_ENGINE_ADDON": addon} if addon else {}
graph = {
    "type": "stdio",
    "command": binary,
    "args": ["serve", "--full-tool-list"],
    "env": {"TRACEDECAY_DATA_DIR": os.environ["TRACEDECAY_DATA_DIR"], "TRACEDECAY_DISABLE_GLOBAL_DB": "1"},
}
for checkout in fixtures:
    code = {"command": command, "args": [*args, checkout, "--mcp"]}
    config = {"mcpServers": {"tracedecay": graph, "tracedecay_code": {"type": "stdio", "env": environment, **code}}}
    path = Path(work, Path(checkout).name)
    path.with_suffix(".mcp.json").write_text(json.dumps(config), encoding="utf-8")
    toml_settings = {**code, **{f"env.{key}": value for key, value in environment.items()}}
    path.with_suffix(".mcp-args").write_text(
        "".join(f"mcp_servers.tracedecay_code.{key}={json.dumps(value, ensure_ascii=False)}\n"
                for key, value in toml_settings.items()),
        encoding="utf-8",
    )
PY
fi

provision_variant() {
  # $1 = condition; provisions $work/plugins/<cond> (hermetic plugin copy).
  local cond="$1" d="$work/plugins/$1"
  [[ "$cond" == "native" ]] && return 0
  [[ -d "$d" ]] && return 0
  mkdir -p "$work/plugins"
  cp -R "$plugin_src" "$d"
  # Point the hook command at the resolved binary and deploy it where Claude
  # loads plugin hooks, as the Claude installer does.
  if [[ -f "$d/hooks/hooks-claude.json" ]]; then
    sed "s#__TRACEDECAY_BIN__#$TD#g" "$d/hooks/hooks-claude.json" > "$d/hooks/hooks.json"
  fi
  # Plugin `commands/` are exposed to Claude as `tracedecay:*` skills too (the
  # Skill tool launches them and their bodies name tracedecay tools), so a
  # skill-free condition must strip them alongside `skills/`.
  case "$cond" in
    no-hints) rm -f "$d"/hooks/*.json ;;   # skills + mcp, no hooks
    no-skills) rm -rf "$d/skills" "$d/commands" ;;       # hooks + mcp, no skills
    bare) rm -f "$d"/hooks/*.json; rm -rf "$d/skills" "$d/commands" ;;
    cli-only) rm -f "$d"/.mcp.json "$d"/mcp.json "$d"/hooks/*.json ;;
  esac
}

# Extra `claude` CLI flags for a given ablation condition. Prints a flag string.
CLAUDE_EXTRA=()
claude_extra_for() {
  CLAUDE_EXTRA=()
  local cond="$1" fdir="$2"
  if [[ "$cond" == "native" ]]; then
    CLAUDE_EXTRA=(--setting-sources user,project,local
                  --strict-mcp-config --mcp-config "$empty_mcp_cfg"
                  --add-dir "$fdir")
    return 0
  fi
  if [[ "$have_plugin" != "1" ]]; then
    echo "error: candidate plugin dir missing; cannot run '$cond' hermetically" >&2
    return 2
  fi
  provision_variant "$cond"
  local selected_mcp="$work/$(basename "$fdir").mcp.json"
  [[ "$cond" == "cli-only" ]] && selected_mcp="$empty_mcp_cfg"
  # The user source is the throwaway profile, which holds only the carried
  # endpoint/auth env and model (see copy_claude_endpoint_profile); ambient
  # plugins, hooks, and CLAUDE.md cannot reach it. Pin MCP explicitly.
  CLAUDE_EXTRA=(--setting-sources user,project,local
                --strict-mcp-config --mcp-config "$selected_mcp"
                --add-dir "$fdir"
                --plugin-dir "$work/plugins/$cond")
  # Hold steering constant for the single-channel ablations; bare gets none.
  if [[ "$cond" == "no-hints" || "$cond" == "no-skills" ]]; then
    CLAUDE_EXTRA+=(--append-system-prompt "$STEER_TEXT")
  fi
}

# ---- select scenarios ------------------------------------------------------ #
python3 "$here/select_scenarios.py" "$EVAL_SCENARIOS_DIR" "${SCENARIOS:-}" \
  "${EVAL_INCLUDE_DEFERRED:-0}" "$LEARNED_SKILL_WORKFLOW" "${EVAL_INCLUDE_BASELINE:-0}" \
  > "$work/selected.tsv"

# ---- run each scenario x host x condition ---------------------------------- #
run_claude() {
  # Uses the global CLAUDE_EXTRA array set by claude_extra_for.
  local prompt="$1" fixture="$2" out="$3" err="$4" model="$5" home="$6" condition="$7"
  local allowed
  allowed="$(claude_allowed_tools "$condition" "$TD")"
  ( cd "$fixture" && HOME="$home" CLAUDE_CONFIG_DIR="$home/.claude" PATH="$EVAL_PATH" \
      timeout "$SCENARIO_TIMEOUT" claude -p "$prompt" \
      --output-format stream-json --verbose --include-hook-events \
      --model "$model" \
      --permission-mode dontAsk --allowedTools "$allowed" \
      --no-session-persistence \
      "${CLAUDE_EXTRA[@]}" ) </dev/null >"$out" 2>"$err"
}
run_codex() {
  local prompt="$1" fixture="$2" out="$3" err="$4" model="$5"
  local setting
  local -a code_mcp=()
  while IFS= read -r setting; do
    code_mcp+=(-c "$setting")
  done < "$work/$(basename "$fixture").mcp-args"
  HOME="$CODEX_EVAL_HOME" CODEX_HOME="$CODEX_EVAL_CONFIG" PATH="$EVAL_PATH" \
    timeout "$SCENARIO_TIMEOUT" codex -a never -s workspace-write exec "$prompt" --json \
      -C "$fixture" --add-dir "$work" --skip-git-repo-check "${CODEX_EPHEMERAL[@]}" --ignore-rules \
      "${code_mcp[@]}" \
      -m "$model" -c "model_reasoning_effort=\"$CODEX_REASONING_EFFORT\"" \
      </dev/null >"$out" 2>"$err"
}

# Transcript/meta basename includes model identity; ablations append condition.
out_base_for() {
  if [[ "$1" == "full" ]]; then
    echo "$2__$3__$4"
  else
    echo "$2__$3__$4__$1"
  fi
}

# Mutation scenarios are graded on the resulting source, not on what the agent
# says. Snapshot every src/**/*.rs file right after the run, then restore src/ to
# the committed fixture so the next run starts clean. Effect scenarios run alone
# (see the main loop) because the fixture directory is shared.
snapshot_effects() {
  python3 - "$1" "$2" <<'PY'
import json, os, sys
root, out = sys.argv[1:3]
files = {}
for d, _, names in os.walk(os.path.join(root, "src")):
    for name in names:
        if name.endswith(".rs"):
            path = os.path.join(d, name)
            with open(path, errors="replace") as f:
                files[os.path.relpath(path, root)] = f.read()
with open(out, "w") as f:
    json.dump(files, f)
PY
  git -C "$1" checkout -q -- src && git -C "$1" clean -fdq -- src
}

# One live scenario x host x model x condition x repetition. Runs in a
# background subshell when PARALLEL > 1, so it must not mutate shared state.
run_one() {
  local cond="$1" sid="$2" host="$3" fixture="$4" prompt="$5" model="$6" base="$7" variant="$8" effect="${9:-0}" rep="${10:-1}"
  local scenario_sha256="${11}" fdir out err start end duration_ms fixture_sha model_settings_json="{}" rc=0 timed_out=false home="$CLAUDE_EVAL_HOME" learned=""
  if [[ -n "$variant" ]]; then
    home="${VARIANT_HOME[$variant]}"
    learned=",\"learned_skill_variant\":\"$variant\",\"learned_skill_id\":\"${VARIANT_SKILL[$variant]}\""
  fi
  [[ "$host" == "codex" ]] && model_settings_json="{\"reasoning_effort\":\"$CODEX_REASONING_EFFORT\"}"
  fdir="$(fixture_dir_for "$fixture")"
  fixture_sha="$fixture_main_sha256"
  [[ "$fixture" == "broken" ]] && fixture_sha="$fixture_broken_sha256"
  [[ "$fixture" == "pr-review" ]] && fixture_sha="$fixture_pr_review_sha256"
  out="$run_dir/${base}.stdout.jsonl"
  err="$run_dir/${base}.stderr.log"
  echo "RUN  $sid [$host/$model/$cond${variant:+/v-$variant}] ..."
  start="$(python3 -c 'import time; print(time.monotonic_ns())')"
  if [[ "$host" == "claude" ]]; then
    claude_extra_for "$cond" "$fdir"
    run_claude "$prompt" "$fdir" "$out" "$err" "$model" "$home" "$cond" || rc=$?
  else
    run_codex "$prompt" "$fdir" "$out" "$err" "$model" || rc=$?
  fi
  end="$(python3 -c 'import time; print(time.monotonic_ns())')"
  duration_ms=$(( (end - start) / 1000000 ))
  [[ $rc -eq 124 ]] && timed_out=true
  [[ "$effect" == 1 ]] && snapshot_effects "$fdir" "$run_dir/${base}.effects.json"
  cat > "$run_dir/${base}.meta.json" <<JSON
{"scenario_id":"$sid","scenario_sha256":"$scenario_sha256","host":"$host","model":"$model","model_settings":$model_settings_json,"rep":$rep,"fixture":"$fixture","fixture_sha256":"$fixture_sha","binary_sha256":"$binary_sha256","channel_condition":"$cond","repeated_query_hints":"$REPEATED_QUERY_HINTS","exit_code":$rc,"duration_ms":$duration_ms,"timed_out":$timed_out$learned}
JSON
  echo "     $sid [$host/$model/$cond${variant:+/v-$variant}] rc=$rc dur=$((duration_ms / 1000)).$((duration_ms % 1000))s bytes=$(wc -c <"$out")"
}

for cond in $CHANNELS; do
# Provision each condition once, before any concurrent run could race on it.
[[ "$have_plugin" == "1" && "$cond" != "native" ]] && provision_variant "$cond"
while IFS=$'\t' read -r sid host fixture effect scenario_sha256 prompt; do
  [[ -z "$sid" ]] && continue
  case " $HOSTS " in *" $host "*) : ;; *) continue ;; esac
  # Ablation of hooks/skills is Claude-only (Codex hooks/skills live host-global
  # under ~/.codex and are not hermetically componentized here).
  if [[ "$host" == "codex" && "$cond" != "full" ]]; then
    [[ "$live" == "1" ]] && echo "skip $sid [codex/$cond]: codex ablation not supported"
    continue
  fi
  fdir="$(fixture_dir_for "$fixture")"
  if [[ "$host" == "claude" ]]; then
    models="$CLAUDE_MODELS"
  else
    models="$CODEX_MODELS"
  fi
  variants=("")
  [[ -n "$LEARNED_SKILL_WORKFLOW" ]] && read -ra variants <<<"$ACTIVE_VARIANTS"
  for model in $models; do
  for variant in "${variants[@]}"; do
  for ((rep = 1; rep <= REPS; rep++)); do
  base="$(out_base_for "$cond" "$sid" "$host" "$model")"
  # Keeps on/off transcripts distinct so both runs can be graded together.
  if [[ "$REPEATED_QUERY_HINTS" == on ]]; then base="${base}__qhints"; fi
  [[ -n "$variant" ]] && base="${base}__v-${variant}"
  [[ "$REPS" -gt 1 ]] && base="${base}__r${rep}"
  if [[ "$live" != "1" ]]; then
    echo "DRY  $sid [$host/$model/$cond${variant:+/v-$variant}] fixture=$fixture${variant:+ skill=${VARIANT_SKILL[$variant]:-none}}"
    if [[ "$host" == "claude" ]]; then claude_extra_for "$cond" "$fdir"; fi
    echo "     cwd=$fdir model=$model extra=[${CLAUDE_EXTRA[*]:-}] prompt=\"$prompt\"" >"$run_dir/${base}.stderr.log"
    : >"$run_dir/${base}.stdout.jsonl"
    continue
  fi
  if [[ "$effect" == 1 ]]; then
    wait  # nothing else may touch the shared fixture while it is mutated
    run_one "$cond" "$sid" "$host" "$fixture" "$prompt" "$model" "$base" "$variant" 1 "$rep" "$scenario_sha256"
  elif [[ "$PARALLEL" -gt 1 ]]; then
    while (( $(jobs -rp | wc -l) >= PARALLEL )); do wait -n || true; done
    run_one "$cond" "$sid" "$host" "$fixture" "$prompt" "$model" "$base" "$variant" 0 "$rep" "$scenario_sha256" &
  else
    run_one "$cond" "$sid" "$host" "$fixture" "$prompt" "$model" "$base" "$variant" 0 "$rep" "$scenario_sha256"
  fi
  done
  done
  done
done < "$work/selected.tsv"
done
wait

# ---- grade ----------------------------------------------------------------- #
if [[ "$live" == "1" ]]; then
  echo "grading..."
  grade_args=(--run-dir "$run_dir" --scenarios "$EVAL_SCENARIOS_DIR")
  [[ -n "${EFFICIENCY_SCORECARD:-}" ]] && grade_args+=(--efficiency-scorecard "$EFFICIENCY_SCORECARD")
  if [[ -n "${EFFICIENCY_SCORECARD:-}" ]]; then
    python3 "$here/grade.py" "${grade_args[@]}" || exit 1
  else
    python3 "$here/grade.py" "${grade_args[@]}" || true
  fi
  if [[ -n "${EVAL_OUT:-}" ]]; then
    mkdir -p "$EVAL_OUT"
    cp "$run_dir/scoreboard.json" "$run_dir/report.md" "$EVAL_OUT/" 2>/dev/null || true
    echo "copied scoreboard.json + report.md to $EVAL_OUT"
  fi
  echo
  echo "scoreboard: $run_dir/scoreboard.json"
  echo "report:     $run_dir/report.md"
else
  echo
  echo "dry run complete. Fixtures built and indexed under $work."
  echo "Set TRACEDECAY_AGENT_EVALS=1 to launch agents for real."
  echo "Selected scenario x host pairs:"
  cat "$work/selected.tsv" | sed 's/\t/  /g' | cut -c1-100
fi
