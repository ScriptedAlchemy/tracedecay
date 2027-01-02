#!/usr/bin/env bash
# Stock Claude Code and OpenCode, with the bundle installed, must each offer a
# model every TraceDecay tool, run one and return its answer. The model is
# scripted (stock-host-model.mjs), so no account or provider is involved.
set -euo pipefail

scripts="$(cd "$(dirname "$0")" && pwd)"
plugin="$(cd "$scripts/../plugin" && pwd)"
tarball="$(realpath "${1:?pass the standalone package tarball}")"
stage="$(mktemp -d)"
cleanup() {
    if [[ -n "${service:-}" ]]; then
        run_stock_host opencode service stop || echo "OpenCode service stop failed" >&2
    fi
    if [[ -n "${model:-}" ]]; then kill "$model"; fi
    rm -rf "$stage"
}
trap cleanup EXIT

export HOME="$stage/home"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_CACHE_HOME="$HOME/.cache"
mkdir -p "$XDG_CONFIG_HOME/opencode/plugins"
npm install --prefix "$stage/client" --offline --ignore-scripts --no-audit --no-fund "$tarball"
npm install --prefix "$stage/hosts" --no-audit --no-fund @anthropic-ai/claude-code@2.1.296 @opencode/cli@2.0.28

git init -q "$stage/project"
cd "$stage/project"
cat > lib.rs <<'RUST'
pub fn add(a: i32, b: i32) -> i32 { a + b }

pub fn total(a: i32) -> i32 { add(a, 1) }

pub fn bystander() -> i32 { 2 }
RUST
git add lib.rs
git -c user.name=TraceDecay -c user.email=test@example.invalid commit -qm 'test: seed host checkout'

node "$scripts/stock-host-model.mjs" "$stage/port" &
model=$!
for _ in {1..100}; do [[ -f "$stage/port" ]] && break; sleep 0.1; done
endpoint="http://127.0.0.1:$(cat "$stage/port")"

run_stock_host() {
    env -i PATH="$stage/client/node_modules/.bin:$stage/hosts/node_modules/.bin:$PATH" \
        HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_DATA_HOME="$XDG_DATA_HOME" \
        XDG_CACHE_HOME="$XDG_CACHE_HOME" NO_COLOR=1 COLUMNS=200 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
        ANTHROPIC_API_KEY=unused ANTHROPIC_BASE_URL="$endpoint" \
        "$@"
}

failed=0
# The model's report, as the host printed it: each offered tool, then the callers of `add`.
check_host() {
    local host=$1 prefix=$2 tool
    for tool in code_source file_impact project_code survey; do
        printf 'offered %stracedecay_%s\n' "$prefix" "$tool"
    done > "$stage/expected"
    if ! diff -u "$stage/expected" <(grep '^offered ' "$stage/$host"); then
        echo "$host does not offer the model exactly the TraceDecay tools above" >&2
        failed=1
    fi
    if ! grep -q 'total.*calls add at 3$' "$stage/$host" || grep -q 'bystander' "$stage/$host"; then
        echo "$host did not return the one caller of add from TraceDecay" >&2
        failed=1
    fi
}

# Otherwise the first request can leave before the server is connected, without its tools.
run_stock_host env MCP_CONNECTION_NONBLOCKING=false claude --plugin-dir "$plugin" --allowedTools mcp__plugin_tracedecay_graph__tracedecay_project_code \
    --print 'Who calls add?' < /dev/null | tee "$stage/claude"
check_host claude mcp__plugin_tracedecay_graph__

ln -s "$plugin"/opencode/{tracedecay,tracedecay-mcp}.ts "$XDG_CONFIG_HOME/opencode/plugins/"
cat > "$XDG_CONFIG_HOME/opencode/opencode.json" <<JSON
{ "provider": { "loopback": { "npm": "@ai-sdk/anthropic", "models": { "reply": {} },
    "options": { "baseURL": "$endpoint/v1", "apiKey": "unused" } } } }
JSON
port="$(node -e 'const s = require("node:net").createServer()
  s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')"
run_stock_host opencode service set port "$port"
service=started

# A new OpenCode service can report an empty list while loading the project.
deadline=$((SECONDS + 180))
while true; do
    run_stock_host opencode mcp list | tee "$stage/mcp"
    if grep -Eq 'tracedecay[[:space:]]+connected$' "$stage/mcp"; then
        break
    fi
    if (( SECONDS >= deadline )); then
        echo "OpenCode did not connect to TraceDecay" >&2
        exit 1
    fi
    sleep 2
done
run_stock_host opencode plugin list | tee "$stage/plugins"
grep -q '^tracedecay-hooks ' "$stage/plugins"
run_stock_host opencode run --auto --model loopback/reply 'Who calls add?' < /dev/null | tee "$stage/opencode"
check_host opencode tools.tracedecay.
exit "$failed"
