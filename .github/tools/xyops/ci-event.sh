#!/bin/bash
# xyOps event tdlinuxci. The job definition comes from the protected branch.
set -euo pipefail
if [[ -x /usr/local/bin/ci-admit ]]; then /usr/local/bin/ci-admit 1800 || true; fi

mirror=$HOME/cache/git/tracedecay.git
mkdir -p "$(dirname "$mirror")"
(
  flock 9
  [[ -d $mirror ]] || git init -q --bare "$mirror"
  git -C "$mirror" fetch -q --prune https://github.com/ScriptedAlchemy/tracedecay.git '+refs/heads/*:refs/heads/*'
) 9>"$HOME/cache/git/tracedecay.lock"

script=$(mktemp)
trap 'rm -f "$script"' EXIT
git -C "$mirror" show refs/heads/master:.github/tools/xyops/linux-ci.sh >"$script"
env -i HOME="$HOME" USER="$(id -un)" LANG=C.UTF-8 CI=true PATH=/usr/local/bin:/usr/bin:/bin \
  ref="${ref:?}" merge="${merge:-}" base_sha="${base_sha:-}" head_ref="${head_ref:-master}" \
  draft="${draft:-false}" benchmarks="${benchmarks:-false}" JOB_ID="${JOB_ID:-manual}" \
  XYOPS_BAZEL_CACHE=grpc://100.125.144.4:50051 bash "$script"
