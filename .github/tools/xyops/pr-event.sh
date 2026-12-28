#!/bin/bash
# For each event, set MODE in the script source (never in a run parameter).
set -euo pipefail
[[ $(hostname -s) == ubuntu-main ]] || { echo 'Expected ubuntu-main'; exit 2; }
if [[ -x /usr/local/bin/ci-admit ]]; then /usr/local/bin/ci-admit 1800 || true; fi
export PATH=/usr/local/bin:/usr/bin:/bin
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
g=$HOME/cache/git/tracedecay.git
mkdir -p "$HOME/cache/git"
master=$(
  set -e
  exec 9> "$HOME/cache/git/tracedecay.lock"
  flock 9
  [[ -d $g ]] || git init -q --bare "$g"
  git -C "$g" fetch -q --prune https://github.com/ScriptedAlchemy/tracedecay.git '+refs/heads/*:refs/heads/*'
  git -C "$g" rev-parse refs/heads/master
)
scripts=$(mktemp -d)
trap 'rm -rf -- "$scripts"' EXIT
for file in td-pr-checks.sh t3-linux.sh; do
  git -C "$g" show "$master:.github/tools/xyops/$file" > "$scripts/$file"
done
bash "$scripts/td-pr-checks.sh" "$MODE" "$scripts/t3-linux.sh" </dev/null
