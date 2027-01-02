#!/bin/bash
# TraceDecay's "Linux tests" from td-remote-t3-bazel.yml, on the owner's Linux machine. See README.md.
# Inputs: ref (a branch or full commit of ScriptedAlchemy/tracedecay), merge (the branch it merges into, to
# test the result as GitHub does for a pull request, or empty), jobs (test files at once).
mirror() { # Only branches and tags. A fork's pull request is never fetched.
  local d=$C/git/$1.git; mkdir -p "$C/git"
  ( flock 9; [[ -d $d ]] || git init -q --bare "$d"
    git -C "$d" fetch -q --prune "https://github.com/ScriptedAlchemy/$1.git" '+refs/heads/*:refs/heads/*' ) 9> "$C/git/$1.lock"
}
tree() { git clone -q --no-checkout "$C/git/$1.git" "$3"; git -C "$3" checkout -q --detach "$2"; }
fetch_node() {
  local d=$TOOLS/node-$1 f=node-v$1-linux-x64.tar.xz; [[ -x $d/bin/node ]] && return
  local t; t=$(mktemp -d "$W/temp/node.XXXX"); cd "$t"
  curl -fsSLO "https://nodejs.org/dist/v$1/$f"; curl -fsSL "https://nodejs.org/dist/v$1/SHASUMS256.txt" | grep "  $f\$" | sha256sum -c -
  mkdir x; tar -xJf "$f" -C x --strip-components=1; mv -T x "$d" 2>/dev/null || [[ -x $d/bin/node ]]
}
fetch_pnpm() { exec 9> "$TOOLS/lock"; flock 9; [[ -x $TOOLS/pnpm-$1/node_modules/.bin/pnpm ]] || npm install --prefix "$TOOLS/pnpm-$1" --no-audit --no-fund "pnpm@$1"; }
fetch_bazelisk() {
  [[ -x $TOOLS/bin/bazel ]] && return
  curl -fsSL -o "$W/temp/bazelisk" https://github.com/bazelbuild/bazelisk/releases/download/v1.31.0/bazelisk-linux-amd64
  echo "37c6c243a5a0d2cb6a16a74012c108c47ae9eb5c0455251881e66e7f393a4ce1  $W/temp/bazelisk" | sha256sum -c -
  chmod 755 "$W/temp/bazelisk"; mv "$W/temp/bazelisk" "$TOOLS/bin/bazel"
}

# A folder that holds this mark, with its own path, belongs to the fleet. fleet-worker.py deletes it once no process uses
# it, unless it is also marked as ready. So open a new folder before you mark it. A running job keeps it open.
mark_folder() (
  cd -P -- "$1" # That keeps the folder in use until the mark is whole.
  printf '%s\n' 'xyOps fleet folder, see .github/tools/xyops/README.md' "$PWD" >.xyops-fleet
)
# No job waits longer than a minute for the worker, whatever holds it up.
fleet_worker() { git -C "$HOME/cache/git/tracedecay.git" show refs/heads/master:.github/tools/xyops/fleet-worker.py | perl -e 'alarm 60; exec @ARGV' python3 - "$@"; }
# Remove folders that this job made, with the worker's own function. It takes the mark last, so the next clean-up finishes
# a removal that was killed. A process that the job left can still use them, and that must not fail the job.
# A stop ends a `wait`, but not a command in the foreground.
remove_own() { fleet_worker remove "$@" & wait $! || echo "The next clean-up of the fleet removes what is left of $*"; }
# Delete what killed jobs left and what no job wants any more. This job does not wait for it, and it holds nothing of the job.
clean_up_fleet() { fleet_worker clean </dev/null >/dev/null 2>&1 6<&- 7<&- 8>&- & }
# Lease a warm Bazel output base, so a job does not clone and extract every external
# repository again. Each base serves one job at a time and starts over weekly or when
# the disk runs low. A job that finds none free uses an empty one. Fd 8 is the lease;
# Bazel's server must not inherit it, or a killed job would keep its base.
warm_bazel_base() {
  local pool=$1 size=$2 fallback=$3 bases=$HOME/cache/bazel-bases n base ready
  mkdir -p "$bases"
  for ((n = 1; n <= size; n++)); do
    exec 8>"$bases/$pool-$n.lock"
    if flock -n 8; then
      base=
      for ready in "$bases/$pool-$n".*/.xyops-ready; do
        [[ -f $ready && -s ${ready%ready}fleet ]] || continue
        if [[ -n $(find "$ready" -mtime +6) ]] || (($(df --output=avail -BG "$bases" | tail -1 | tr -dc 0-9) < 100)); then
          rm -f -- "$ready" # No job uses this base again, and the clean-up deletes it.
        else
          base=${ready%/*}
        fi
      done
      if [[ -z $base ]]; then
        clean_up_fleet
        base=$(mktemp -d "$bases/$pool-$n.XXXXXX")
        touch "$base/.xyops-ready" # An empty base is complete.
        mark_folder "$base"
      fi
      # Bazel keeps crate paths of the last checkout here, and that checkout is gone.
      rm -f -- "$base/MODULE.bazel.lock"
      echo "Bazel output base: ${base##*/}"
      BAZEL_BASE=$base
      return
    fi
    exec 8>&-
  done
  echo "Bazel output base: new, every $pool base is in use"
  BAZEL_BASE=$fallback
}

# Other TraceDecay jobs source these helpers from the trusted master revision.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0

if [[ -z ${T3_CLEAN:-} ]]; then
  exec env -i T3_CLEAN=1 HOME="$HOME" USER="$(id -un)" LANG=C.UTF-8 CI=true PATH=/usr/local/bin:/usr/bin:/bin \
    ref="${ref:-master}" merge="${merge:-}" jobs="${jobs:-24}" JOB_ID="${JOB_ID:-manual}" bash "$0" "$@"
fi
set -euo pipefail
if (($#)); then
  [[ $# == 2 && $1 == --qualify-only && -r $2 ]] || { echo "Invalid qualification arguments" >&2; exit 2; }
fi
[[ $ref =~ ^[A-Za-z0-9._/-]+$ && $ref != -* && $ref != *..* && $jobs =~ ^[1-9][0-9]?$ && $merge =~ ^[A-Za-z0-9._/-]*$ ]] || { echo "Bad ref or jobs"; exit 2; }
C=$HOME/cache; TOOLS=$HOME/tools
mkdir -p "$C/engines" "$TOOLS/bin" "$HOME/jobs"
clean_up_fleet
W=$(mktemp -d "$HOME/jobs/$JOB_ID.XXXX"); exec 7<"$W"; mark_folder "$W"; mkdir "$W/temp"
# The SDK test has 120 seconds and copies 20,000 small files. On the shared disk each one can
# wait for the ext4 journal, which other jobs keep busy, so that test writes to memory.
sdk_tmp=$(mktemp -d /dev/shm/td-sdk-job.XXXXXX); exec 6<"$sdk_tmp"; mark_folder "$sdk_tmp"
# run-tests.mjs puts the temporary files of all tests there too. So they go with this folder after a cancelled job.
export TD_SDK_TMPDIR=$sdk_tmp
cleanup() { cd /; remove_own "$W" "$sdk_tmp"; }
trap cleanup EXIT
began=$SECONDS
# Each step has its own shell, so its folder stays its own and its first error stops it.
step() {
  local n=$1 s=$SECONDS code=0 log; shift
  log=$W/temp/log.${n//\//-} # A step may be named after a branch.
  set +e; (set -e; "$@") > "$log" 2>&1; code=$?; set -e
  if [[ $code == 0 ]]; then echo "$((SECONDS - s)) s  $n"; return; fi
  echo "FAILED after $((SECONDS - s)) s  $n"; tail -n 80 "$log"; exit 1
}

mirrors() { mirror tracedecay & local a=$!; mirror t3code & local b=$!; mirror t3-plugins & local c=$!; wait $a && wait $b && wait $c; }
step fetch-sources mirrors
G=$C/git/tracedecay.git
if [[ $ref =~ ^[0-9a-f]{40}$ ]]; then
  sha=$ref; [[ -n $(git -C "$G" for-each-ref --contains "$sha" --count=1 refs/heads 2>/dev/null) ]] || { echo "$ref is on no branch of ScriptedAlchemy/tracedecay"; exit 2; }
else sha=$(git -C "$G" rev-parse --verify -q "refs/heads/$ref^{commit}") || { echo "No branch $ref"; exit 2; }; fi
export GITHUB_SHA=$sha GITHUB_WORKSPACE=$W/src RUNNER_TEMP=$W/temp RUNNER_OS=Linux RUNNER_ARCH=X64 TMPDIR=$W/temp/tmp
mkdir -p "$TMPDIR"; echo "TraceDecay $sha ($ref), $jobs test files at once"
step checkout tree tracedecay "$sha" "$W/src"; cd "$W/src"
if [[ -n $merge ]]; then
  with=$(git -C "$G" rev-parse --verify -q "refs/heads/$merge^{commit}") || { echo "No branch $merge"; exit 2; }
  git checkout -q --detach "$with" # GitHub makes the base the first parent.
  step "merge-into-$merge" git -c user.name=xyops -c user.email=xyops@localhost merge -q --no-edit "$sha"
  export GITHUB_SHA; GITHUB_SHA=$(git rev-parse HEAD)
fi
pin() { sed -n "s/^  $1: //p" .github/workflows/td-remote-t3-bazel.yml; }
export T3_PIN_SHA; T3_PIN_SHA=$(pin T3_PIN_SHA)
step checkout-t3 tree t3code "$T3_PIN_SHA" "$W/src/t3code"
step checkout-plugins tree t3-plugins "$(pin T3_PLUGINS_PIN_SHA)" "$W/src/t3-plugins"
export T3_ROOT=$W/src/t3code TRACEDECAY_ENGINE_ADDON=$W/src/bazel-bin/engine/node/tracedecay_engine_node.node
field() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["engines"]["node"] if sys.argv[2]=="node" else d["packageManager"].split("@")[1].split("+")[0])' "$1" "$2"; }
node=$(field t3code/package.json node); td_pnpm=$(field package.json pnpm); t3_pnpm=$(field t3code/package.json pnpm)
step node fetch_node "$node"; export PATH=$TOOLS/node-$node/bin:$TOOLS/bin:$PATH
step pnpm fetch_pnpm "$td_pnpm"; step pnpm-t3 fetch_pnpm "$t3_pnpm"; step bazel fetch_bazelisk
export npm_config_store_dir=$C/pnpm npm_config_cache=$C/npm BAZELISK_HOME=$C/bazelisk
base=$PATH
engine() { # Same command as build-engine. The key covers every input file.
  local key; key=$(ImageOS=ubuntu-main node .github/actions/build-engine/key.mjs Linux-X64 ci); local f=$C/engines/$key.node
  # Bazel's server outlives a cancelled job. It must not inherit the lock, or every later job waits for it.
  engine_bazel() { bazel --output_base="$C/bazel-out" "$@" 9>&-; }
  rm -rf bazel-bin bazel-out bazel-src bazel-testlogs; mkdir -p "$(dirname "$TRACEDECAY_ENGINE_ADDON")"
  ( flock 9
    if [[ ! -s $f ]]; then
      # A failed or cancelled build leaves links to its own checkout, which is gone by now.
      [[ ! -d $C/bazel-out ]] || engine_bazel clean --expunge
      engine_bazel build --config=ci --jobs=32 --symlink_prefix=/ --disk_cache="$C/bazel-disk" --experimental_disk_cache_gc_max_size=30G --repository_cache="$C/bazel-repo" //engine/node:addon
      cp -L "$(engine_bazel info --config=ci bazel-bin)/engine/node/tracedecay_engine_node.node" "$f.new"; mv "$f.new" "$f"
      engine_bazel clean --expunge
    else echo "reused $key"; touch "$f"; fi
    cp "$f" "$TRACEDECAY_ENGINE_ADDON"
    ls -t "$C/engines"/*.node | tail -n +6 | xargs -r rm -f ) 9> "$C/engines/lock"
  chmod 555 "$TRACEDECAY_ENGINE_ADDON"
}
install_td() { PATH=$TOOLS/pnpm-$td_pnpm/node_modules/.bin:$base pnpm install --frozen-lockfile; }
install_t3() { cd t3code; PATH=$TOOLS/pnpm-$t3_pnpm/node_modules/.bin:$base pnpm install --frozen-lockfile --filter @t3tools/monorepo --filter t3... \
  --filter @t3tools/web... --filter @t3tools/scripts... --filter @t3tools/plugin-thread-context... --filter @t3tools/desktop; }
step coverage node .github/tools/remote-canary/check-test-coverage.mjs
(step engine engine) & e=$!; (step install install_td) & a=$!; (step install-t3 install_t3) & b=$!
ok=0; wait $e || ok=1; wait $a || ok=1; wait $b || ok=1; [[ $ok == 0 ]] || exit 1
export PATH=$TOOLS/pnpm-$t3_pnpm/node_modules/.bin:$base
target=linux-x64-glibc
# Master's copy of this script tests every revision, so the plugin's scripts can end in `.mjs` or `.ts`.
remotes() { node plugin/t3/build.*s "$T3_ROOT" --engine --target $target --addon "$TRACEDECAY_ENGINE_ADDON" --addon-sha256 "$(sha256sum "$TRACEDECAY_ENGINE_ADDON" | cut -d' ' -f1)"; }
step build-remotes remotes
companion() {
  mkdir "$RUNNER_TEMP/verified"; local d=$RUNNER_TEMP/verified/companion
  node plugin/t3/package.*s "$T3_ROOT" "$d" --target $target
  local p; p=$(sha256sum "$d/federation-artifacts.json" | cut -d' ' -f1)
  bash .github/tools/remote-canary/qualify.sh "$d" "$p" "$RUNNER_TEMP/verified"; printf '%s\n' "$p" > "$RUNNER_TEMP/verified/manifest.sha256"
}
step package-companion companion
offline_companion() {
  local source=$W/offline-source
  local launcher=${1:-$RUNNER_TEMP/offline.sh}
  local companion=$RUNNER_TEMP/verified/companion
  local installed=$RUNNER_TEMP/offline-installed
  local pin
  pin=$(tr -d '\r\n' < "$RUNNER_TEMP/verified/manifest.sha256")
  if [[ -z ${1:-} ]]; then
    git -C "$G" show refs/heads/master:.github/tools/remote-canary/offline.sh >"$launcher"
  fi

  # Keep built remotes and the development add-on out of the installation checkout.
  git worktree add -q --detach "$source" "$GITHUB_SHA"
  tree t3code "$T3_PIN_SHA" "$source/t3code"
  cd "$source"
  export T3_ROOT=$source/t3code GITHUB_WORKSPACE=$source
  unset TRACEDECAY_ENGINE_ADDON
  install_td
  (install_t3)
  node plugin/t3/build.*s "$T3_ROOT" --prepare
  test ! -e plugin/t3/dist
  test ! -e bazel-bin

  bash "$launcher" --xyops node plugin/t3/distribution.*s install "$T3_ROOT" "$installed" "$pin" "$companion"
  bash "$launcher" --xyops node plugin/t3/qualification.*s smoke "$installed" "$pin"
  export TD_CANDIDATE_DISTRIBUTION=$companion TD_CANDIDATE_SHA256=$pin TD_QUALIFY_SHA256=$pin
  export T3CODE_PACKAGED_PLUGIN_ARTIFACT_STORE=$installed/plugin-artifacts
  xargs bash "$launcher" --xyops bash .github/tools/remote-canary/node-test.sh \
    < .github/tools/remote-canary/tests/installed-offline.txt
}

step native-engine-contract bash .github/tools/remote-canary/node-test.sh engine/node/tests/*.cjs
step install-companion-offline offline_companion "${2:-}"
if [[ ${1:-} == --qualify-only ]]; then
  exit 0
fi
lens() { (cd t3code && node scripts/t3-api/build.ts --output "$RUNNER_TEMP/t3-api"); cd t3-plugins
  pnpm install --frozen-lockfile --filter t3-plugins --filter @t3tools/plugin-pr-lens...; python3 ../.github/tools/remote-canary/build-pr-lens.py "$RUNNER_TEMP/t3-api"; test -s plugins/pr-lens/dist/web/mf-manifest.json; }
step pr-lens lens; export T3_PR_LENS_DIST=$W/src/t3-plugins/plugins/pr-lens/dist/web
browsers() { dashboard/node_modules/.bin/playwright install --only-shell chromium; "$T3_ROOT/apps/web/node_modules/.bin/playwright" install --only-shell chromium; }
step chromium browsers
echo "Ready after $((SECONDS - began)) s"
# Every test has a time limit. Several suites that start together would all run too slowly.
if [[ -x /usr/local/bin/ci-admit ]]; then /usr/local/bin/ci-admit 900 || true; fi
s=$SECONDS; code=0
TEST_JOBS=$jobs bash .github/tools/remote-canary/linux-suite.sh host evidence installed native > "$W/temp/suite.log" 2>&1 || code=$?
sed 's/\x1b\[[0-9;?]*[A-Za-z]//g' "$W/temp/suite.log" > "$W/temp/suite.txt"
grep -E '^::error::|^ ?FAIL |^ *(Expected|AssertionError|TimeoutError|Error:)' "$W/temp/suite.txt" | awk '!s[$0]++' | head -60 || true
grep '^reader timings ' "$W/temp/suite.txt" || true
grep -A 11 '^Slowest of' "$W/temp/suite.txt" || tail -40 "$W/temp/suite.txt"
mkdir -p "$HOME/logs"; gzip -c "$W/temp/suite.txt" > "$HOME/logs/$JOB_ID.suite.gz"; ls -t "$HOME/logs"/*.gz | tail -n +21 | xargs -r rm -f
echo "Tests: $([[ $code == 0 ]] && echo passed || echo FAILED) in $((SECONDS - s)) s. Whole job: $((SECONDS - began)) s."
exit "$code"
