#!/bin/bash
# A root-owned sudo target that runs as the unprivileged xyops-ci user.
set -euo pipefail
[[ $(id -un) == xyops-ci && $(uname -s)/$(uname -m) == Darwin/arm64 ]] || exit 2
exec /usr/bin/env -i HOME=/Users/xyops-ci USER=xyops-ci LANG=en_US.UTF-8 CI=true \
  PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin \
  GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 CSC_IDENTITY_AUTO_DISCOVERY=false \
  /bin/bash -s -- "$@" <<'XYOPS_MAC_JOB'
set -euo pipefail
[[ $# == 4 || $# == 5 ]] || exit 2
case $1 in
  tdmac) repo=tracedecay; branch=master; job=.github/tools/xyops/tracedecay-mac.sh ;;
  t3ios) repo=t3code; branch=main; job=.github/scriptedalchemy/xyops-ios.sh ;;
  t3mobile) repo=t3code; branch=main; job=.github/scriptedalchemy/xyops-mobile-static.sh ;;
  *) echo "Unknown macOS CI event" >&2; exit 2 ;;
esac
ref=${2:-$branch}
merge=$3
job_id=$4
head_ref=${5:-}
[[ $job_id =~ ^[a-zA-Z0-9]+$ ]] || { echo "Invalid xyOps job ID" >&2; exit 2; }
[[ $ref == "$branch" || $ref =~ ^[0-9a-f]{40}$ ]] || { echo "Expected the default branch or a commit SHA" >&2; exit 2; }
[[ -z $merge ]] || git check-ref-format "refs/heads/$merge"
[[ $ref != "$branch" || -z $merge ]] || { echo "Expected a commit SHA to merge" >&2; exit 2; }

umask 077
mkdir -p "$HOME/jobs"
work=$(mktemp -d "$HOME/jobs/$job_id.XXXXXXXX")
exec 7<"$work" # The fleet's clean-up leaves a folder that a process has open. See mark_folder in t3-linux.sh.
mark_folder() (
  cd -P -- "$1" || exit # That keeps the folder in use until the mark is whole.
  printf '%s\n' 'xyOps fleet folder, see .github/tools/xyops/README.md' "$PWD" >.xyops-fleet
)
mark_folder "$work"
account=$HOME
# Cancelling stops only this shell, so stop the job's processes too. One that
# still outlives the job must not change the job's result.
cleanup() {
  cd /
  if pkill -TERM -f "$work"; then
    sleep 2
    pkill -KILL -f "$work" || true
  fi
  # The worker's own function takes the mark last, so the next clean-up finishes a removal that was killed.
  # No job waits for it longer than a minute.
  HOME=$account /usr/bin/perl -e 'alarm 60; exec @ARGV' /usr/bin/python3 -I /usr/local/libexec/xyops-fleet-worker remove "$work" ||
    echo "The next clean-up of the fleet removes what is left of $work" >&2
}
trap cleanup EXIT
mkdir -p "$work"/{home,tmp,xdg}
export XYOPS_CACHE="$HOME/cache/$repo"
mkdir -p "$XYOPS_CACHE"
# The fleet's clean-up limits these caches. It gives up none while a job has a folder in `jobs` open, so this comes after that.
caches="npm pnpm"
[[ $repo != tracedecay ]] || caches="$caches electron bazelisk bazel-disk bazel-repo playwright"
for cache in $caches; do
  # Someone was stopped while making it. With an empty mark it is the clean-up's, which can be deleting it right now.
  [[ -e $XYOPS_CACHE/$cache/.xyops-fleet ]] || rm -f "$XYOPS_CACHE/$cache/.xyops-ready"
  rmdir "$XYOPS_CACHE/$cache" 2>/dev/null || true
  if mkdir "$XYOPS_CACHE/$cache" 2>/dev/null; then
    # An empty cache is complete. Another job that starts now can remove it or its marker. Then this one goes without.
    { touch "$XYOPS_CACHE/$cache/.xyops-ready" && mark_folder "$XYOPS_CACHE/$cache"; } 2>/dev/null || true
  fi
  if [[ ! -f $XYOPS_CACHE/$cache/.xyops-ready || ! -s $XYOPS_CACHE/$cache/.xyops-fleet ]]; then
    echo "$XYOPS_CACHE/$cache is not marked as ready, so this job starts without caches"
    XYOPS_CACHE=$work/cache
    mkdir "$XYOPS_CACHE"
    break
  fi
  touch "$XYOPS_CACHE/$cache" # The least recently used goes first.
done
export HOME="$work/home" TMPDIR="$work/tmp" XDG_RUNTIME_DIR="$work/xdg"
export RUNNER_TEMP="$TMPDIR" RUNNER_OS=macOS RUNNER_ARCH=ARM64
export GITHUB_WORKSPACE="$work/src" GITHUB_RUN_ID="$job_id"

git_public() {
  git -c core.hooksPath=/dev/null -c credential.helper= "$@"
}
git_public init -q "$GITHUB_WORKSPACE"
cd "$GITHUB_WORKSPACE"
git_public remote add origin "https://github.com/ScriptedAlchemy/$repo.git"
if [[ -n $head_ref ]]; then
  git check-ref-format "refs/heads/$head_ref"
  remote_head=$(git_public ls-remote origin "refs/heads/$head_ref")
  [[ ${remote_head%%$'\t'*} == "$ref" ]] || {
    echo "The queued commit is no longer the pull request branch head" >&2; exit 2;
  }
fi
if [[ $ref == "$branch" ]]; then
  git_public fetch -q --filter=blob:none --no-tags --depth=1 origin "refs/heads/$branch"
else
  # GitHub's pull refs may also contain code from forks.
  git_public fetch -q --filter=blob:none --no-tags origin '+refs/heads/*:refs/remotes/origin/*'
fi
base="refs/remotes/origin/$branch"
git_public show "$base:$job" > "$work/job.sh"
if [[ $repo == t3code ]]; then
  git_public sparse-checkout set --no-cone '/*' '!/.repos/'
fi
[[ $ref != "$branch" ]] || ref=$(git_public rev-parse "$base")
if [[ -z $merge ]]; then
  git_public merge-base --is-ancestor "$ref" "$base"
  git_public checkout -q --detach "$ref"
else
  [[ -n $(git_public for-each-ref --contains "$ref" --count=1 refs/remotes/origin) ]] || {
    echo "Commit is on no branch of ScriptedAlchemy/$repo" >&2; exit 2;
  }
  git_public checkout -q --detach "refs/remotes/origin/$merge"
  git_public -c user.name=xyOps -c user.email=xyops@localhost merge -q --no-edit "$ref"
fi
export GITHUB_SHA
GITHUB_SHA=$(git_public rev-parse HEAD)
echo "ScriptedAlchemy/$repo $ref, tested at $GITHUB_SHA"
/bin/bash "$work/job.sh" </dev/null
XYOPS_MAC_JOB
