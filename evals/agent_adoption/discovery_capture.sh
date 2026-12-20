#!/usr/bin/env bash
# Index a disposable copy of the orders fixture under an isolated daemon and
# capture every advertised tool list with discovery_replay.py.
#   discovery_capture.sh BIN OUT_DIR [CODE_SERVER_COMMAND]
# CODE_SERVER_COMMAND runs from the repository root, e.g.
# "node plugin/t3/standalone.mjs".
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$here/../.." && pwd)"
binary="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
out="$(mkdir -p "$2" && cd "$2" && pwd)"
code_server="${3:-}"

if [[ "${DISCOVERY_CAPTURE_ISOLATED:-}" != 1 ]]; then
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/discovery-capture.XXXXXX")"
  trap 'rm -rf "$scratch"' EXIT
  mkdir -p "$scratch/home" "$scratch/tmp"
  export HOME="$scratch/home" TMPDIR="$scratch/tmp" TRACEDECAY_DISABLE_GLOBAL_DB=1
  export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
  export XDG_CACHE_HOME="$HOME/.cache" XDG_STATE_HOME="$HOME/.local/state"
  export CODEX_HOME="$HOME/.codex" CLAUDE_CONFIG_DIR="$HOME/.claude"
  "$repo_root/scripts/with-isolated-tracedecay-daemon.sh" --bin "$binary" \
    --lifecycle-label "discovery capture daemon" -- \
    env DISCOVERY_CAPTURE_ISOLATED=1 "$0" "$binary" "$out" "$code_server"
  exit $?
fi

fixture="$TMPDIR/fixture-main"
cp -R "$here/fixture" "$fixture"
git -C "$fixture" init -q
git -C "$fixture" -c user.name=eval -c user.email=eval@example.invalid add -A
git -C "$fixture" -c user.name=eval -c user.email=eval@example.invalid commit -qm "init: orders fixture"
( cd "$fixture" && "$binary" init --wait >/dev/null )
args=(capture --binary "$binary" --checkout "$fixture" --out "$out")
[[ -z "$code_server" ]] || args+=(--code-server "$code_server" --code-server-cwd "$repo_root")
python3 "$here/discovery_replay.py" "${args[@]}"
