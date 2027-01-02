#!/bin/bash
# Run a TraceDecay PR check using the job driver and cache helpers from master.
set -euo pipefail
if [[ -z ${TD_CLEAN:-} ]]; then
  exec env -i TD_CLEAN=1 HOME="$HOME" LANG=C.UTF-8 CI=true PATH=/usr/local/bin:/usr/bin:/bin \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 \
    ref="${ref:-master}" merge="${merge:-}" JOB_ID="${JOB_ID:-manual}" bash "$0" "$@"
fi

mode=$1
JOB_TEMP=$PWD
[[ $(hostname -s) == ubuntu-main ]] || { echo 'Expected ubuntu-main'; exit 2; }
[[ $JOB_ID =~ ^[A-Za-z0-9_-]+$ ]] || { echo 'Invalid job ID'; exit 2; }
[[ $ref == master || $ref =~ ^[a-f0-9]{40}$ ]] || { echo 'Expected a full commit SHA'; exit 2; }
[[ -z $merge ]] || git check-ref-format "refs/heads/$merge"
[[ $ref != master || -z $merge ]] || { echo 'Expected a PR SHA to merge'; exit 2; }

C=$HOME/cache TOOLS=$HOME/tools
G=$C/git/tracedecay.git
mkdir -p "$HOME/pr-checks" "$TOOLS/bin"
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
remove_leftovers "$HOME/pr-checks" '(j[a-z0-9]+|manual)\.[A-Za-z0-9]{6}'
W=$(mktemp -d "$HOME/pr-checks/$JOB_ID.XXXXXX")
exec 7<"$W"
# The package tests limit each npm command to 60 seconds. On the shared disk npm waits for
# the ext4 journal, which the fsyncs of other jobs keep busy, so those tests write to memory.
remove_leftovers /dev/shm 'td-package\.[A-Za-z0-9]{6}'
package_tmp=$(mktemp -d /dev/shm/td-package.XXXXXX)
exec 6<"$package_tmp"
cleanup() { cd /; delete_tree "$HOME/pr-checks" "$W"; delete_tree /dev/shm "$package_tmp"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export RUNNER_TEMP=$W/temp TMPDIR=$W/temp/tmp RUNNER_OS=Linux RUNNER_ARCH=X64
export npm_config_cache=$C/npm BAZELISK_HOME=$C/bazelisk
export PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright
mkdir -p "$TMPDIR"
# The event refreshes this mirror and resolves both scripts from one master commit.
source "$2"
if [[ $ref == master ]]; then
  ref=$(git -C "$G" rev-parse 'refs/heads/master^{commit}')
else
  [[ -n $(git -C "$G" for-each-ref --contains "$ref" --count=1 refs/heads 2>/dev/null) ]] || {
    echo "$ref is on no branch of ScriptedAlchemy/tracedecay"; exit 2;
  }
fi
echo "Testing $mode at $ref${merge:+ merged into $merge}"
tree tracedecay "$ref" "$W/src"
cd "$W/src"
if [[ -n $merge ]]; then
  git checkout -q --detach "refs/remotes/origin/$merge"
  git -c user.name=xyops -c user.email=xyops@localhost merge -q --no-edit "$ref"
fi
export GITHUB_SHA GITHUB_WORKSPACE=$PWD
GITHUB_SHA=$(git rev-parse HEAD)

node_tools() {
  local node=26.15.1 pnpm_version
  (fetch_node "$node")
  export PATH="$TOOLS/node-$node/bin:$TOOLS/bin:$PATH"
  pnpm_version=$(node -p 'require("./package.json").packageManager.split("@")[1].split("+")[0]')
  (fetch_pnpm "$pnpm_version")
  export PATH="$TOOLS/pnpm-$pnpm_version/node_modules/.bin:$PATH"
}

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

prepare_bazel() {
  fetch_bazelisk
  mkdir -p "$W/bin"
  warm_bazel_base "check-$mode" 1 "$W/bazel"
  export TD_BAZELISK=$TOOLS/bin/bazel TD_BAZEL_CACHE=$C TD_BAZEL_OUTPUT=$BAZEL_BASE
  cat > "$W/bin/bazel" <<'BAZEL'
#!/bin/bash
exec "$TD_BAZELISK" --batch --output_user_root="$TD_BAZEL_CACHE/bazel" --output_base="$TD_BAZEL_OUTPUT" "$@" \
  --disk_cache="$TD_BAZEL_CACHE/bazel-disk" --experimental_disk_cache_gc_max_size=30G \
  --repository_cache="$TD_BAZEL_CACHE/bazel-repo" 8>&-
BAZEL
  chmod +x "$W/bin/bazel"
  export PATH="$W/bin:$PATH"
}

plugin_validation() {
  node_tools
  local schema=$RUNNER_TEMP/schema
  npm install --prefix "$schema" --no-save --no-audit --no-fund ajv-cli@5.0.0 ajv-formats@2.1.1
  export PATH="$schema/node_modules/.bin:$PATH"
  ajv compile --spec=draft7 -c ajv-formats \
    -s tests/fixtures/cursor-schemas/plugin.schema.json \
    -s tests/fixtures/cursor-schemas/marketplace.schema.json \
    -s tests/fixtures/cursor-schemas/mcp.schema.json \
    -s tests/fixtures/cursor-schemas/hooks.schema.json
  ajv validate --spec=draft7 -c ajv-formats --errors=text \
    -s tests/fixtures/cursor-schemas/plugin.schema.json -d plugin/.cursor-plugin/plugin.json

  python3 - <<'PYTHON'
import json
from pathlib import Path

for path in Path("plugin").rglob("*.json"):
    try:
        json.loads(path.read_bytes())
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from error
PYTHON

  (
    export HOME="$RUNNER_TEMP/claude" DISABLE_AUTOUPDATER=1
    mkdir -p "$HOME"
    curl -fsSL https://claude.ai/install.sh | bash
    "$HOME/.local/bin/claude" plugin validate plugin --strict
  )
  pnpm install --frozen-lockfile
  node scripts/check-agent-guidance.mjs
  node --test tests/agent_guidance_check_test.mjs
}

hermetic_evals() {
  python3 evals/agent_adoption/run.py --host claude --list
  python3 evals/agent_adoption/run.py --host codex --list
  prepare_bazel
  bazel test --jobs=12 --test_output=errors //evals/agent_adoption:selftest
  python3 evals/agent_adoption/stock_check_selftest.py
  python3 scripts/test-portable-process.py
}

upstream_compat() {
  prepare_bazel
  bazel build --config=ci --jobs=32 \
    --experimental_fetch_all_coverage_outputs \
    --experimental_split_coverage_postprocessing \
    --incompatible_check_testonly_for_output_files \
    --incompatible_exclude_starlark_flags_from_exec_config \
    --incompatible_no_implicit_file_export \
    --rewind_lost_inputs \
    //engine/... //scripts/...
}

install_dashboard() {
  node_tools
  pnpm install --frozen-lockfile
}

fetch_blender() {
  local release=blender-5.2.3-linux-x64
  local digest=78486c018b4443efe5e75ab54c290ed8c15abafd249b862c2c9ce2530a918eec
  local archive=$RUNNER_TEMP/$release.tar.xz
  (
    flock 9
    if [[ ! -x $BLENDER_BIN ]]; then
      local mirror
      for mirror in https://mirrors.ocf.berkeley.edu https://mirrors.dotsrc.org; do
        curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --connect-timeout 20 --max-time 300 \
          -o "$archive" "$mirror/blender/release/Blender5.2/$release.tar.xz" || continue
        if echo "$digest  $archive" | sha256sum -c -; then
          tar -xf "$archive" -C "$RUNNER_TEMP"
          mv -T "$RUNNER_TEMP/$release" "$(dirname "$BLENDER_BIN")"
          break
        fi
      done
    fi
    test -x "$BLENDER_BIN"
  ) 9>"$TOOLS/$release.lock"
}

blender_round_trip() {
  export BLENDER_BIN="$TOOLS/blender-5.2.3-linux-x64/blender"
  export BRAMBLEWICK_JOBS_DIR="$RUNNER_TEMP/models"
  fetch_blender
  install_dashboard
  cd dashboard
  pnpm exec playwright install chromium
  node scripts/bramblewick-blender/catalog.cjs rabbit rabbit-source 42
  node scripts/bramblewick-blender/catalog.cjs crossing harbor-source 17
  python3 -m venv "$RUNNER_TEMP/venv"
  "$RUNNER_TEMP/venv/bin/python" -m pip install -r scripts/bramblewick-blender/requirements.txt
  "$RUNNER_TEMP/venv/bin/python" scripts/bramblewick-blender/smoke.py rabbit-source harbor-source
}

terrain() {
  local code=0
  export TERRAIN_OUT="$RUNNER_TEMP/terrain"
  install_dashboard
  cd dashboard
  pnpm exec playwright install chromium
  pnpm exec tsx e2e/terrain/run.ts | sed 's/^/terrain: /' || code=$?
  if [[ -d $TERRAIN_OUT ]]; then
    tar -czf "$JOB_TEMP/bramblewick-terrain.tar.gz" -C "$TERRAIN_OUT" .
    echo '{"xy":1,"files":[{"path":"bramblewick-terrain.tar.gz","delete":true}]}'
  fi
  return "$code"
}

sdk_conformance() {
  install_dashboard
  prepare_bazel
  bazel build --config=dist --config=ci --jobs=32 //engine/node:addon
  local addon=$PWD/bazel-bin/engine/node/tracedecay_engine_node.node
  local standalone_dir=$RUNNER_TEMP/standalone
  mkdir -p "$standalone_dir"
  # Master's copy of this script tests every revision, so the plugin's scripts can end in `.mjs` or `.ts`.
  node plugin/t3/package-standalone.*s "$standalone_dir/package" --addon "$addon" \
    --addon-sha256 "$(sha256sum "$addon" | cut -d' ' -f1)"
  local filename
  filename=$(cd "$standalone_dir/package" && npm pack --ignore-scripts --offline --silent --pack-destination "$standalone_dir")
  [[ $filename =~ ^tracedecay-standalone-[0-9][0-9A-Za-z.+-]*\.tgz$ ]]
  export TD_STANDALONE_TARBALL="$standalone_dir/$filename"
  node plugin/t3/package-npm.*s "$TD_STANDALONE_TARBALL" "$standalone_dir/npm"
  local dirty
  dirty=$(git status --porcelain --untracked-files=normal)
  if [[ -n $dirty ]]; then
    printf 'The standalone package was built from a modified checkout\n%s\n' "$dirty"
    return 1
  fi
  TMPDIR=$package_tmp TD_NPM_PACKAGES="$standalone_dir/npm" TD_STANDALONE_PLATFORM=x86_64-linux TEST_JOBS=1 \
    node .github/tools/remote-canary/run-tests.mjs plugin/t3/test/release/standalonePackage.test.ts \
      plugin/t3/test/release/npmPackages.test.ts

  bazel build --config=ci --jobs=32 //dashboard:npm_package
  export TD_DASHBOARD_TARBALL="$PWD/bazel-bin/dashboard/tracedecay-dashboard.tgz"
  test -s "$TD_DASHBOARD_TARBALL"
  dashboard/node_modules/.bin/playwright install --only-shell chromium
  (
    cd sdks/typescript
    pnpm run typecheck
    pnpm run build
    filename=$(npm pack --silent --offline --ignore-scripts --pack-destination "$RUNNER_TEMP")
    [[ $filename =~ ^tracedecay-sdk-[0-9][0-9A-Za-z.+-]*\.tgz$ ]]
    export TRACEDECAY_SDK_TARBALL="$RUNNER_TEMP/$filename" TD_STANDALONE_BROWSER=1
    test -s "$TRACEDECAY_SDK_TARBALL"
    pnpm run test:installed
  )
  (
    export HOME="$RUNNER_TEMP/ingestion" TMPDIR="$RUNNER_TEMP/ingestion"
    mkdir -p "$HOME"
    printf '%s\n' '{"private":true}' > "$HOME/package.json"
    npm install --prefix "$HOME" --offline --ignore-scripts --no-audit --no-fund \
      "$TD_STANDALONE_TARBALL" "$TD_DASHBOARD_TARBALL"
    export TD_INGESTION_CLI="$HOME/node_modules/.bin/tracedecay"
    python3 scripts/bench-installed-ingestion.py --check-standalone
  )
}

case "$mode" in
  plugin-validation) plugin_validation ;;
  hermetic-evals) hermetic_evals ;;
  upstream-compat) upstream_compat ;;
  bramblewick-blender) blender_round_trip ;;
  bramblewick-terrain) terrain ;;
  sdk-conformance) sdk_conformance ;;
  *) echo "Unknown check: $mode"; exit 2 ;;
esac
