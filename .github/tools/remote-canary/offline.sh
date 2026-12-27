#!/usr/bin/env bash
# Run a command without outside network access. Linux gets a new network
# namespace, so every process has only loopback. Windows blocks outbound traffic
# from this Node executable, which also runs the T3 CLI, the host fixture and the
# engine worker. Other Windows programs, such as Git, keep their access.
# A connection to one address must succeed outside the block and fail inside it.
set -euo pipefail
(($#)) || { echo 'Pass a command to run offline.' >&2; exit 2; }

# Print the connected address. Exit 3 only when the connection itself fails.
probe() {
  node -e 'const socket = require("node:net").connect(443, process.argv[1])
    socket.setTimeout(10000, () => socket.destroy(Error("timed out")))
    socket.on("connect", () => { console.log(socket.remoteAddress); socket.destroy() })
    socket.on("error", error => { console.error("Outbound connection: " + (error.code ?? error.message)); process.exitCode = 3 })' "$1"
}

if [[ $1 == --isolated ]]; then
  shift
  # The address needs no DNS, so a failed lookup cannot pass as a block. Every
  # attempt must fail, so one dropped connection cannot pass as a block either.
  for _ in 1 2 3; do
    status=0
    probe "${OFFLINE_ADDRESS:?}" || status=$?
    case $status in
      3) ;;
      0) echo 'The command can still reach the network.' >&2; exit 1 ;;
      *) echo "The network probe failed with exit code $status." >&2; exit 1 ;;
    esac
  done
  exec "$@"
fi

worker=false
if [[ $1 == --xyops ]]; then
  shift
  [[ ${RUNNER_OS:-} == Linux && $# -gt 0 ]] || { echo 'Pass a Linux command to run offline.' >&2; exit 2; }
  worker=true
fi

if [[ $worker == false && ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo 'This changes network rules. Run it only on a disposable GitHub-hosted runner.' >&2
  exit 2
fi
# Retry only a failed connection. A broken probe stops at once.
for delay in 0 5 15; do
  sleep "$delay"
  status=0
  OFFLINE_ADDRESS=$(probe github.com | tr -d '\r') || status=$?
  ((status == 3)) || break
done
((status == 0)) || { echo 'No network before the block, so the block proves nothing.' >&2; exit 1; }
export OFFLINE_ADDRESS

case "$RUNNER_OS" in
  Linux)
    if [[ $worker == true ]]; then
      # Map only the job's UID. Namespace capabilities let it bring up
      # loopback without granting any permissions on the worker itself.
      exec unshare --map-current-user --keep-caps --net -- bash -c \
        'ip link set lo up && exec "$@"' offline bash "$0" --isolated "$@"
    fi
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
        -RemoteAddress "1.0.0.0-126.255.255.255", "128.0.0.0-223.255.255.255", "2000::/3", "fc00::/7", "fe80::/10" | Out-Null'
    bash "$0" --isolated "$@"
    ;;
  *)
    echo "No network block for $RUNNER_OS." >&2
    exit 2
    ;;
esac
