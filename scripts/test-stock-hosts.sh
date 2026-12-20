#!/usr/bin/env bash
set -euo pipefail

plugin="$(cd "$(dirname "$0")/../plugin" && pwd)"
tarball="$(realpath "${1:?pass the standalone package tarball}")"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

export HOME="$stage/home"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" XDG_CACHE_HOME="$HOME/.cache"
mkdir -p "$XDG_CONFIG_HOME/opencode/plugins"
npm install --prefix "$stage/client" --offline --ignore-scripts --no-audit --no-fund "$tarball"
npm install --prefix "$stage/hosts" --no-audit --no-fund @anthropic-ai/claude-code@2.1.296 @opencode/cli@2.0.28

git init -q "$stage/project"
cd "$stage/project"
printf 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n' > lib.rs
git add lib.rs
git -c user.name=TraceDecay -c user.email=test@example.invalid commit -qm 'test: seed host checkout'

run_stock_host() {
    env -i PATH="$stage/client/node_modules/.bin:$stage/hosts/node_modules/.bin:$PATH" \
        HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_DATA_HOME="$XDG_DATA_HOME" \
        XDG_CACHE_HOME="$XDG_CACHE_HOME" NO_COLOR=1 COLUMNS=200 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
        "$@"
}

run_stock_host claude --plugin-dir "$plugin" mcp list | tee "$stage/claude"
grep -Eq '^plugin:tracedecay:graph: .* Connected$' "$stage/claude"

ln -s "$plugin"/opencode/{tracedecay,tracedecay-mcp}.ts "$XDG_CONFIG_HOME/opencode/plugins/"
port="$(node -e 'const s = require("node:net").createServer()
  s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')"
run_stock_host opencode service set port "$port"
trap 'run_stock_host opencode service stop || echo "OpenCode service stop failed" >&2; rm -rf "$stage"' EXIT

# A new OpenCode service can report an empty list while loading the project.
deadline=$((SECONDS + 180))
while true; do
    run_stock_host opencode mcp list | tee "$stage/opencode"
    if grep -Eq 'tracedecay[[:space:]]+connected$' "$stage/opencode"; then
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
grep -q '^tracedecay-mcp ' "$stage/plugins"
