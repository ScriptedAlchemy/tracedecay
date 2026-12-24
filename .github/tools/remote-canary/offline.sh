#!/usr/bin/env bash
# Run a command with loopback as its only network. Linux gets a new network
# namespace. Windows blocks outbound traffic from this Node executable, which
# also runs the T3 CLI, the host fixture and the engine worker.
# The same connection must succeed outside the block and fail inside it.
set -euo pipefail
(($#)) || { echo 'Pass a command to run offline.' >&2; exit 2; }

connects() {
  node -e 'const socket = require("node:net").connect(443, "github.com")
    socket.setTimeout(10000, () => socket.destroy(Error("timed out")))
    socket.on("connect", () => process.exit(0))
    socket.on("error", error => { console.log("Outbound connection: " + (error.code ?? error.message)); process.exit(1) })'
}

if [[ $1 == --isolated ]]; then
  shift
  if connects; then
    echo 'The command can still reach the network.' >&2
    exit 1
  fi
  exec "$@"
fi

if [[ ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo 'This changes network rules. Run it only on a disposable GitHub-hosted runner.' >&2
  exit 2
fi
connects || { echo 'No network before the block, so the block proves nothing.' >&2; exit 1; }

case "$RUNNER_OS" in
  Linux)
    # Root creates the namespace. The command keeps the runner's own user.
    sudo --preserve-env env "PATH=$PATH" "HOME=$HOME" unshare --net -- bash -c \
      'ip link set lo up && exec setpriv --reuid="$1" --regid="$2" --init-groups -- "${@:3}"' \
      offline "$(id -u)" "$(id -g)" bash "$0" --isolated "$@"
    ;;
  Windows)
    OFFLINE_NODE=$(node -p process.execPath | tr -d '\r')
    OFFLINE_RULE="tracedecay-offline-$$"
    export OFFLINE_NODE OFFLINE_RULE
    trap 'powershell -NoProfile -Command "Remove-NetFirewallRule -DisplayName \$env:OFFLINE_RULE -ErrorAction SilentlyContinue"' EXIT
    # The address ranges leave out loopback. Git Bash must not rewrite them as paths.
    MSYS_NO_PATHCONV=1 powershell -NoProfile -Command '$ErrorActionPreference = "Stop"
      Set-NetFirewallProfile -All -Enabled True
      New-NetFirewallRule -DisplayName $env:OFFLINE_RULE -Direction Outbound -Action Block -Program $env:OFFLINE_NODE `
        -RemoteAddress "1.0.0.0-126.255.255.255", "128.0.0.0-223.255.255.255", "2000::/3" | Out-Null'
    bash "$0" --isolated "$@"
    ;;
  *)
    echo "No network block for $RUNNER_OS." >&2
    exit 2
    ;;
esac
