#!/bin/bash
# TraceDecay CI on the private Linux worker. ci-event.sh supplies a clean environment.
set -euo pipefail
# xyOps passes the job's data on stdin. A test that reads stdin, such as one that
# runs git mktree, must find it empty as it does on GitHub.
exec </dev/null

job_folder=$PWD
cache=$HOME/cache
tools=$HOME/tools
# Delete a path if it is really inside a folder. A link goes, and what it leads to stays.
delete_tree() {
  local root parent
  root=$(cd -P -- "$1" && pwd) && parent=$(cd -P -- "$(dirname -- "$2")" && pwd) || return 1
  [[ $parent/ == "${root%/}"/* && ${2##*/} != .. ]] || { echo "Refusing to delete $2, which is not in $1" >&2; return 1; }
  if [[ -d $2 && ! -L $2 ]]; then
    # Bazel leaves read-only folders. Other folders can link the same files, so the modes of files stay.
    find -P "$2" -type d \( ! -perm -u+rx -exec chmod u+rwx {} \; -o ! -perm -u+w -exec chmod u+rwx {} + \)
  fi
  rm -rf -- "$2"
}
# Whether a process works in a folder or has something in it open. If nobody can tell, it does.
in_use() {
  [[ -n $(readlink "/proc/$$/cwd") ]] || return 0
  [[ -n $(find /proc/[0-9]*/{cwd,root,exe,fd} \( -lname "$1" -o -lname "$1/*" \) -print -quit 2>/dev/null) ]] ||
    grep -qsF -- "$1/" /proc/[0-9]*/maps /proc/net/unix
}
# A killed job cannot clean up. Remove its folders, which mktemp named for this script. A running job keeps
# its folders open, however long it runs.
remove_leftovers() {
  local root folder
  root=$(cd -P -- "$1" && pwd) || return 0
  while IFS= read -r -d '' folder; do
    in_use "$folder" || delete_tree "$root" "$folder" || true
  done < <(find -P "$root" -mindepth 1 -maxdepth 1 -type d -user "$(id -un)" -mmin +720 \
    -regextype posix-extended -regex ".*/$2" -print0)
}
temporary=${TMPDIR:-/tmp}
remove_leftovers "$temporary" 'tdlinuxci\.[A-Za-z0-9]{8}'
scratch=$(mktemp -d "$temporary/tdlinuxci.XXXXXXXX")
exec 7<"$scratch"
scripts_pid=
# The package tests limit each npm command to 60 seconds. On the shared disk npm waits for
# the ext4 journal, which the fsyncs of other jobs keep busy, so those tests write to memory.
remove_leftovers /dev/shm 'td-package\.[A-Za-z0-9]{6}'
package_tmp=$(mktemp -d /dev/shm/td-package.XXXXXX)
exec 6<"$package_tmp"
cleanup() {
  if [[ -n $scripts_pid ]]; then
    pkill -P "$scripts_pid" || true
    kill "$scripts_pid" 2>/dev/null || true
  fi
  if [[ -n ${BAZEL_OUTPUT_BASE:-} ]]; then
    bazel --output_base="$BAZEL_OUTPUT_BASE" shutdown >/dev/null 2>&1 8>&- || true
  fi
  delete_tree "$temporary" "$scratch"
  delete_tree /dev/shm "$package_tmp"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
export CI=true RUNNER_TEMP=$scratch RUNNER_OS=Linux RUNNER_ARCH=X64
export TMPDIR=$scratch/tmp BAZELISK_HOME=$cache/bazelisk
export npm_config_cache=$cache/npm npm_config_store_dir=$cache/pnpm
mkdir -p "$TMPDIR" "$cache/bazel-repo"

checkout() {
  [[ $ref =~ ^[0-9a-f]{40}$ && ${merge:-} =~ ^[A-Za-z0-9._/-]*$ &&
     ( -z ${base_sha:-} || $base_sha =~ ^[0-9a-f]{40}$ ) &&
     ${draft:-false} =~ ^(true|false)$ && ${benchmarks:-false} =~ ^(true|false)$ ]] || { echo "Invalid CI revision or pull request metadata" >&2; return 2; }
  local mirror=$cache/git/tracedecay.git
  local base_tip
  [[ -n $(git -C "$mirror" for-each-ref --contains "$ref" --count=1 refs/heads) ]] ||
    { echo "$ref is on no branch of the source repository" >&2; return 2; }
  git clone -q --no-checkout "$mirror" "$scratch/src"
  cd "$scratch/src"
  if [[ -n $merge ]]; then
    base_tip=$(git -C "$mirror" rev-parse --verify "refs/heads/$merge^{commit}")
    BASE_SHA=${base_sha:-$base_tip}
    git -C "$mirror" merge-base --is-ancestor "$BASE_SHA" "$base_tip"
    git checkout -q --detach "$BASE_SHA"
    git -c user.name=xyOps -c user.email=xyops@localhost merge -q --no-edit "$ref"
    EVENT_NAME=pull_request
  else
    git checkout -q --detach "$ref"
    BEFORE_SHA=$(git rev-parse "$ref^")
    EVENT_NAME=push
  fi
  HEAD_SHA=$ref
}
if [[ ${1:-} == --current-worktree ]]; then
  # fleet sends a shallow snapshot. Fetch history from the published candidate
  # branch for the commit policy.
  if [[ $(git rev-parse --is-shallow-repository) == true ]]; then
    git fetch --quiet --unshallow https://github.com/ScriptedAlchemy/tracedecay.git "${TD_CI_VALIDATION_REF:?}"
  fi
  EVENT_NAME=pull_request
  HEAD_SHA=$(git rev-parse HEAD)
  BASE_SHA=$(git rev-parse HEAD^)
else
  checkout
fi
export EVENT_NAME HEAD_SHA BASE_SHA BEFORE_SHA DEFAULT_BRANCH=master
export GITHUB_WORKSPACE=$PWD GITHUB_SHA
GITHUB_SHA=$(git rev-parse HEAD)

install_tools() {
  # The event runs on the same worker as t3linux and commonly has these already.
  local node_version=26.15.1 pnpm_version node_archive bazelisk_url
  local node_dir=$tools/node-$node_version
  mkdir -p "$tools/bin"
  (
    flock 9
    if [[ ! -x $node_dir/bin/node ]]; then
      cd "$scratch"
      node_archive=node-v$node_version-linux-x64.tar.xz
      curl -fsSLO "https://nodejs.org/dist/v$node_version/$node_archive"
      curl -fsSL "https://nodejs.org/dist/v$node_version/SHASUMS256.txt" |
        grep "  $node_archive\$" | sha256sum -c -
      mkdir node
      tar -xf "$node_archive" -C node --strip-components=1
      mv -T node "$node_dir" || test -x "$node_dir/bin/node"
    fi
    if [[ ! -x $tools/bin/bazel ]]; then
      bazelisk_url=https://github.com/bazelbuild/bazelisk/releases/download/v1.31.0/bazelisk-linux-amd64
      curl -fsSL -o "$scratch/bazelisk" "$bazelisk_url"
      echo "37c6c243a5a0d2cb6a16a74012c108c47ae9eb5c0455251881e66e7f393a4ce1  $scratch/bazelisk" | sha256sum -c -
      install -m 755 "$scratch/bazelisk" "$tools/bin/bazel"
    fi
  ) 9>"$tools/linux-ci.lock"
  export PATH=$node_dir/bin:$tools/bin:$PATH
  pnpm_version=$(node -p 'require("./package.json").packageManager.split("@")[1].split("+")[0]')
  (
    flock 9
    [[ -x $tools/pnpm-$pnpm_version/node_modules/.bin/pnpm ]] ||
      npm install --prefix "$tools/pnpm-$pnpm_version" --no-audit --no-fund "pnpm@$pnpm_version"
  ) 9>"$tools/lock"
  export PATH=$tools/pnpm-$pnpm_version/node_modules/.bin:$PATH
}
if [[ ${1:-} != --current-worktree ]]; then
  install_tools
fi
command -v bazel
pnpm_executable=$(command -v pnpm)
node --version
# Bazel tests invoke pnpm through execve, which needs a shebang even when
# an installed npm launcher works under Bash's shell-script fallback.
mkdir -p "$scratch/bin"
printf '#!/bin/bash\nexec %q "$@"\n' "$pnpm_executable" >"$scratch/bin/pnpm"
chmod +x "$scratch/bin/pnpm"
export PATH=$scratch/bin:$PATH

# The canonical rbe-linux profile exposes this path to Zig's sandbox.
mkdir -p /tmp/zig-cache
test -w /tmp/zig-cache

# Lease a warm Bazel output base, so a job does not clone and extract every external
# repository again. Each base serves one job at a time and starts over weekly or when
# the disk runs low. A job that finds none free uses an empty one. Fd 8 is the lease;
# Bazel's server must not inherit it, or a killed job would keep its base.
warm_bazel_base() {
  local pool=$1 size=$2 fallback=$3 bases=$HOME/cache/bazel-bases n base free
  mkdir -p "$bases"
  for ((n = 1; n <= size; n++)); do
    base=$bases/$pool-$n
    exec 8>"$base.lock"
    if flock -n 8; then
      free=$(df --output=avail -BG "$bases" | tail -1 | tr -dc 0-9)
      if [[ -L $base || -n $(find "$base.created" -mtime +6 2>/dev/null) ]] || ((free < 100)); then
        delete_tree "$HOME/cache" "$base"
        rm -f -- "$base.created"
      fi
      [[ -e $base.created ]] || touch "$base.created"
      # Bazel keeps crate paths of the last checkout here, and that checkout is gone.
      rm -f -- "$base/MODULE.bazel.lock"
      echo "Bazel output base: $pool-$n"
      BAZEL_BASE=$base
      return
    fi
    exec 8>&-
  done
  echo "Bazel output base: new, every $pool base is in use"
  BAZEL_BASE=$fallback
}

# Pull requests never share a base with master, whose jobs publish to the shared cache.
if [[ $EVENT_NAME == pull_request ]]; then
  warm_bazel_base ci-pull 3 "$scratch/bazel-output"
else
  warm_bazel_base ci-master 1 "$scratch/bazel-output"
fi
export BAZEL_OUTPUT_BASE=$BAZEL_BASE
bazel_settings=(
  --config=ci --config=rbe-linux --jobs=24 --local_resources=cpu=24
  --repository_cache="$cache/bazel-repo" --remote_download_outputs=toplevel
)
if [[ -n ${XYOPS_BAZEL_CACHE:-} ]]; then
  bazel_settings+=(
    --remote_cache="$XYOPS_BAZEL_CACHE" --remote_instance_name=main --remote_cache_compression
    --remote_timeout=30 --remote_retries=3
  )
  if [[ $EVENT_NAME == pull_request ]]; then
    bazel_settings+=(--noremote_upload_local_results)
  fi
else
  bazel_settings+=(--disk_cache="$cache/bazel-disk")
fi
build() {
  local command=$1
  shift
  bazel --output_base="$BAZEL_OUTPUT_BASE" --max_idle_secs=60 "$command" "${bazel_settings[@]}" "$@" 8>&-
}

failed=0
step() {
  local name=$1 started=$SECONDS status=0
  shift
  echo "=== $name ==="
  # Preserve errexit within each step while continuing to report other checks.
  set +e
  (set -e; "$@")
  status=$?
  set -e
  printf '%s: %s in %s seconds\n' "$name" "$([[ $status == 0 ]] && echo passed || echo failed)" "$((SECONDS - started))"
  if ((status != 0)); then
    failed=1
  fi
}

repository_scripts() {
  scripts/lint-ci-commits.sh
  node plugin/t3/tla/checkModels.mjs
  node scripts/check-tool-schemas.mjs
  node --test tests/tool_schema_check_test.mjs
  scripts/check-release-pr-integrity.sh HEAD HEAD
  local test
  for test in lint-commit-range commit-msg-hook checkout-bytes worktree-gc bazel-workspace-status \
    build-mcpb package-release-archive plan-release-recovery \
    check-release-artifacts generate-release-inventory release-draft npm-release-packages check-dev-skill-mirrors \
    render-codex-hook-inputs; do
    python3 "scripts/test-$test.py"
  done
  bash tests/pr_run_cleanup_test.sh
  python3 .github/tools/xyops/test-bridge.py
  python3 .github/tools/xyops/bridge-models.py
  python3 .github/tools/xyops/test-fleet.py
  # Master's copy of this script also tests pull requests whose base does not have this file yet.
  [[ ! -f .github/tools/xyops/fleet-models.py ]] || python3 .github/tools/xyops/fleet-models.py
  node --test scripts/publish-npm-packages.test.mjs scripts/companion-publication.test.mjs
  if [[ $EVENT_NAME == pull_request ]]; then
    for test in release_drift_check release_safety install_script release_pr_integrity dashboard_bundle_check; do
      bash "tests/${test}_test.sh"
    done
  fi
  python3 scripts/check-dev-skill-mirrors.py check
  bash .codex/skills/introspecting-tracedecay-usage/scripts/project-analytics.test.sh
  bash .codex/skills/self-improving-from-usage-logs/scripts/friction-scan.test.sh
}

# The one test of the whole product: an installed plugin, a running T3, an agent's edit and the world in a browser.
# Its own clone keeps the links that its build makes out of the checkout that the other steps test.
real_run() {
  local script=.github/tools/remote-canary/real-run.sh addon code=0
  # An older base has no such test yet. A pull request cannot drop it: its base then still has it.
  if [[ ! -e $script ]] && ! git cat-file -e "${BASE_SHA:-HEAD}:$script" 2>/dev/null; then
    echo "This base does not have $script yet"
    return
  fi
  build build //engine/node:addon
  addon=$(build info bazel-bin)/engine/node/tracedecay_engine_node.node
  git clone -q --shared . "$scratch/real-run-src"
  cd "$scratch/real-run-src"
  pnpm install --frozen-lockfile
  TRACEDECAY_ENGINE_ADDON=$addon bash "$script" "$cache/real-run" 8>&- || code=$?
  if ((code != 0)) && [[ -d $scratch/real-run/evidence ]]; then
    tar -czf "$job_folder/real-run.tar.gz" -C "$scratch/real-run/evidence" .
    echo '{"xy":1,"files":[{"path":"real-run.tar.gz","delete":true}]}'
  fi
  return "$code"
}

repository_bazel() {
  build test //scripts:unused_tool_context_measure_test \
    //scripts:configure_ci_fleet_test //scripts:release_pr_refresh_test
}

linux_tests() {
  local targets=(//... -//dashboard:all
    -//scripts:unused_tool_context_measure_test -//scripts:configure_ci_fleet_test)
  build build -- "${targets[@]}"
  build test -- "${targets[@]}"
}

standalone() {
  local profile=$1 addon bin pack filename checksum
  local output=$scratch/$profile
  local mode=()
  if [[ $profile == dist ]]; then
    mode+=(--config=dist)
  fi
  build build "${mode[@]}" //engine/node:addon
  bin=$(build info "${mode[@]}" bazel-bin)
  addon=$bin/engine/node/tracedecay_engine_node.node
  checksum=$(sha256sum "$addon" | cut -d ' ' -f1)
  mkdir -p "$output"
  pack=$output/package
  # Master's copy of this script tests every revision, so the plugin's scripts can end in `.mjs` or `.ts`.
  node plugin/t3/package-standalone.*s "$pack" --addon "$addon" --addon-sha256 "$checksum"
  filename=$(cd "$pack" && npm pack --ignore-scripts --offline --silent --pack-destination "$output")
  [[ $filename =~ ^tracedecay-standalone-[0-9][0-9A-Za-z.+-]*\.tgz$ ]]
  mv "$output/$filename" "$output/tracedecay-standalone.tgz"
  node plugin/t3/package-npm.*s "$output/tracedecay-standalone.tgz" "$output/npm"
  test -z "$(git status --porcelain --untracked-files=normal)"
  TMPDIR=$package_tmp TD_STANDALONE_TARBALL=$output/tracedecay-standalone.tgz TD_NPM_PACKAGES=$output/npm \
    TD_STANDALONE_PLATFORM=x86_64-linux TEST_JOBS=1 node .github/tools/remote-canary/run-tests.mjs \
    plugin/t3/test/release/standalonePackage.test.ts plugin/t3/test/release/npmPackages.test.ts
}

index_benchmark() {
  build build //engine/node:addon
  TRACEDECAY_ENGINE_ADDON=$(build info bazel-bin)/engine/node/tracedecay_engine_node.node \
    node engine/node/tests/support/index-benchmark.cjs
}

stock_hosts() {
  local archive=$scratch/rust-cli.tar.gz rust_cli=$scratch/rust-cli
  local package=$scratch/fastbuild/tracedecay-standalone.tgz
  bash scripts/test-stock-hosts.sh "$package"
  curl -fsSL --retry 3 -o "$archive" \
    https://github.com/ScriptedAlchemy/tracedecay/releases/download/v1.0.0-beta.137/tracedecay-beta-v1.0.0-beta.137-x86_64-linux.tar.gz
  echo "47eb8813c42fd0e45d2e90b41b9972b851d5cc396be0c19b1ef001539ce2e8a2  $archive" | sha256sum -c -
  mkdir "$rust_cli"
  tar -xzf "$archive" -C "$rust_cli"
  TD_STANDALONE_TARBALL=$package TD_RUST_CLI=$rust_cli/tracedecay node --test plugin/pi/index.test.ts plugin/opencode/tracedecay.test.ts scripts/test-stock-pi.test.mjs
}

dashboard() {
  build test //dashboard:all
  pnpm --dir dashboard run contracts:check
  build build //dashboard:npm_package //dashboard:app_dist //dashboard:workspace_package
  local dashboard_dir
  dashboard_dir=$(build info bazel-bin)/dashboard
  python3 scripts/test-dashboard-package.py . "$dashboard_dir/app-dist" \
    "$dashboard_dir/workspace-package" "$dashboard_dir/tracedecay-dashboard.tgz"
  python3 scripts/generate-release-inventory.py dashboard \
    --archive "$dashboard_dir/tracedecay-dashboard.tgz" --tag "v$(cat version.txt)" \
    --source-sha "$GITHUB_SHA" --source-epoch "$(git show -s --format=%ct HEAD)" \
    --output "$scratch/tracedecay-dashboard.spdx.json"
}

shipped() {
  local platform=x86_64-linux
  local package=$scratch/dist/tracedecay-standalone.tgz
  local version=$(cat version.txt)
  local prefix=$scratch/tracedecay-v$version-$platform
  standalone dist
  python3 scripts/package-release-archive.py --package "$package" --version "$version" \
    --output "$prefix.tar.gz" --format tar.gz --epoch "$(git show -s --format=%ct HEAD)"
  python3 scripts/build-mcpb.py build --package "$package" --output "$prefix.mcpb" \
    --version "$version" --platform "$platform"
  python3 scripts/build-mcpb.py exercise --bundle "$prefix.mcpb" --version "$version" --platform "$platform"
}

pnpm install --frozen-lockfile
# These scripts use neither Bazel nor its outputs, so they overlap the Bazel steps.
# They must not inherit the output base lease.
scripts_log=$scratch/repository-scripts.log
(step "Repository gates (scripts)" repository_scripts; exit "$failed") >"$scripts_log" 2>&1 8>&- &
scripts_pid=$!
# The slower suites come after it.
step "Real TraceDecay run" real_run
step "Repository gates (Bazel)" repository_bazel
step Dashboard dashboard
if [[ ${draft:-false} != true ]]; then
  step "Test Linux" linux_tests
  if [[ ${benchmarks:-false} == true ]]; then
    step "Validate engine benchmark inputs" index_benchmark
  fi
  step "Build debug CLI" standalone fastbuild
  step "Claude Code + OpenCode integration (stock)" stock_hosts
  if [[ $EVENT_NAME == push || ${head_ref:-} == release-please--* ]]; then
    step "Shipped CLI build (x86_64-linux)" shipped
  fi
fi
wait "$scripts_pid" || failed=1
scripts_pid=
cat "$scripts_log"
# Feature gates requires the repository policy and each applicable check above.
[[ ${draft:-false} == true ]] ||
  printf 'Feature gates: %s\n' "$([[ $failed == 0 ]] && echo passed || echo failed)"
exit "$failed"
