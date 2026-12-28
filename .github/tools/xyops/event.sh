#!/bin/bash
# The script of the xyOps event "t3linux". It runs master's t3-linux.sh, so a pull request cannot change its own test.
set -euo pipefail
if [[ -x /usr/local/bin/ci-admit ]]; then /usr/local/bin/ci-admit 1800 || true; fi
g=$HOME/cache/git/tracedecay.git; mkdir -p "$HOME/cache/git"
( flock 9; [[ -d $g ]] || git init -q --bare "$g"
  git -C "$g" fetch -q --prune https://github.com/ScriptedAlchemy/tracedecay.git '+refs/heads/*:refs/heads/*' ) 9> "$HOME/cache/git/tracedecay.lock"
script=$(mktemp); trap 'rm -f "$script"' EXIT
git -C "$g" show refs/heads/master:.github/tools/xyops/t3-linux.sh > "$script"
bash "$script"
