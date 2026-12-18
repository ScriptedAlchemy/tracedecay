#!/usr/bin/env bash
set -euo pipefail

# Smoke suite for the installed dashboard package against a real native CLI.
#
#   tests/dashboard_package_installed_test.sh <native CLI binary> <dashboard npm tgz>
#
# The suite installs the tarball into a disposable profile and drives the
# shipped `tracedecay dashboard` command through a private daemon. It never
# touches the operator's profile, never reaches a registry, and runs no browser
# or Bazel target. Each daemon lifetime is owned by the repository's isolated
# daemon harness, which also owns its socket, readiness, and teardown.

usage() {
  cat >&2 <<'EOF'
usage: tests/dashboard_package_installed_test.sh <native CLI binary> <dashboard npm tgz>
EOF
  exit 2
}

fail() {
  echo "dashboard-package-installed: $*" >&2
  exit 1
}

[[ $# -ge 1 ]] || usage
repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
daemon_harness="$repo_root/scripts/with-isolated-tracedecay-daemon.sh"

if [[ $1 == --run || $1 == --after-restart ]]; then
  [[ $# -eq 5 ]] || usage
  phase=$1
  cli=$2
  project=$3
  package_dir=$4
  scratch=$5
  cd -- "$project"

  cli_status=0
  cli_out=""
  cli_err=""
  launch_url=""

  run_cli() {
    local log="$scratch/cli"
    set +e
    "$cli" "$@" >"$log.out" 2>"$log.err" </dev/null
    cli_status=$?
    set -e
    cli_out="$(cat "$log.out")"
    cli_err="$(cat "$log.err")"
  }

  expect_refusal() {
    local code=$1 label=$2
    run_cli dashboard --host 127.0.0.1 --port 0 --path "$project"
    if ((cli_status == 0)); then
      fail "$label: dashboard start succeeded but expected $code: $cli_err"
    fi
    [[ $cli_err == *"($code)"* ]] ||
      fail "$label: expected refusal code $code, got:
$cli_err"
    [[ $cli_out != *"listening on"* ]] ||
      fail "$label: a refused start still announced a listener"
  }

  start_dashboard() {
    run_cli dashboard --host 127.0.0.1 --port 0 --path "$project"
    if ((cli_status != 0)); then
      fail "dashboard start failed: $cli_err"
    fi
    launch_url="$(sed -n 's/^tracedecay dashboard listening on //p' <<<"$cli_out" | head -n 1)"
    [[ -n $launch_url ]] || fail "dashboard announced no launch URL"
  }

  stop_dashboard() {
    run_cli tool --project "$project" dashboard --args '{"action":"stop"}'
    if ((cli_status != 0)); then
      fail "dashboard stop failed: $cli_err"
    fi
  }

  place_package() {
    local source=$1
    rm -rf "$package_dir"
    mkdir -p "$(dirname -- "$package_dir")"
    cp -R "$source" "$package_dir"
  }

  fetch() {
    local path=$1 origin token
    origin="${launch_url%%/\?token=*}"
    token="${launch_url#*\?token=}"
    python3 - "$origin$path" "$token" <<'PY'
import base64, sys, urllib.request
url, token = sys.argv[1], sys.argv[2]
request = urllib.request.Request(url)
request.add_header("Authorization", "Basic " + base64.b64encode(f"tracedecay:{token}".encode()).decode())
with urllib.request.urlopen(request, timeout=10) as response:
    sys.stdout.buffer.write(response.read())
PY
  }

  index_bytes() {
    fetch "/"
  }

  verify_http_representations() {
    python3 - "$launch_url" "$package_dir/app-dist" <<'PYTHON'
import base64
import json
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

launch_url, dist = sys.argv[1], Path(sys.argv[2])
origin, token = launch_url.split("/?token=", 1)
authorization = "Basic " + base64.b64encode(f"tracedecay:{token}".encode()).decode()

with urlopen(Request(origin + "/", headers={"Accept-Encoding": "gzip"}), timeout=10) as response:
    manifest = json.loads((dist / "asset-manifest.json").read_bytes())
    assert response.headers["Content-Encoding"] == "gzip"
    assert response.read() == (dist / manifest["gzip"]["index.html"]).read_bytes()

capabilities_url = origin + "/api/capabilities"
try:
    urlopen(capabilities_url, timeout=10)
except HTTPError as error:
    assert error.code == 401, error
else:
    raise AssertionError("anonymous dashboard API request was admitted")

request = Request(capabilities_url, headers={"Authorization": authorization})
with urlopen(request, timeout=10) as response:
    assert json.load(response)["name"] == "tracedecay-dashboard"
PYTHON
  }

  if [[ $phase == --after-restart ]]; then
    run_cli status --json
    ((cli_status == 0)) || fail "project did not mount after daemon restart: $cli_err"
    start_dashboard
    [[ $(index_bytes) == *"<title>TraceDecay</title>"* ]] ||
      fail "the restarted daemon did not serve the installed dashboard"
    stop_dashboard
    exit 0
  fi

  run_cli init
  ((cli_status == 0)) || fail "project init failed: $cli_err"
  run_cli status --json
  ((cli_status == 0)) || fail "project did not mount: $cli_err"

  echo "== 1/7 missing package refuses before binding"
  expect_refusal dashboard_missing "missing"

  echo "== 2/7 exact-release mismatch refuses before binding"
  cp -R "$scratch/pristine-package" "$scratch/mismatch-package"
  node - "$scratch/mismatch-package/package.json" <<'PY'
const fs = require("fs");
const path = process.argv[2];
const metadata = JSON.parse(fs.readFileSync(path, "utf8"));
metadata.version = "0.0.0-dashboard-mismatch";
fs.writeFileSync(path, JSON.stringify(metadata, null, 2) + "\n");
PY
  place_package "$scratch/mismatch-package"
  expect_refusal dashboard_incompatible "incompatible"

  echo "== 3/7 tampered package refuses before binding"
  place_package "$scratch/pristine-package"
  printf '<!doctype html><title>tampered</title>' >"$package_dir/app-dist/index.html"
  expect_refusal dashboard_corrupt "corrupt"

  echo "== 4/7 repair restores the dashboard"
  place_package "$scratch/pristine-package"
  start_dashboard
  [[ $(index_bytes) == *"<title>TraceDecay</title>"* ]] ||
    fail "repaired dashboard served an unexpected index"
  verify_http_representations
  stop_dashboard

  echo "== 5/7 a running listener keeps its validated snapshot"
  start_dashboard
  served_before="$(index_bytes)"
  printf '<!doctype html><title>replaced</title>' >"$package_dir/app-dist/index.html"
  run_cli dashboard --host 127.0.0.1 --port 0 --path "$project"
  ((cli_status == 0)) && [[ $cli_out == *"already listening on $launch_url"* ]] ||
    fail "existing listener was not reused: $cli_err"
  served_after="$(index_bytes)"
  [[ $served_after == "$served_before" ]] ||
    fail "a running listener served bytes changed after it started"
  stop_dashboard
  # With the listener gone, the tampered package is refused again.
  expect_refusal dashboard_corrupt "corrupt after stop"

  echo "== 6/7 a repaired package is served by the next listener"
  place_package "$scratch/pristine-package"
  start_dashboard
  [[ $(index_bytes) == *"<title>TraceDecay</title>"* ]] ||
    fail "repaired package was not served after the tampered one was replaced"
  stop_dashboard

  exit 0
fi

[[ $# -eq 2 ]] || usage
cli_input=$1
tgz_input=$2
[[ -x $cli_input ]] || fail "native CLI binary is not executable: $cli_input"
[[ -f $tgz_input ]] || fail "dashboard npm tarball is missing: $tgz_input"
[[ -f $daemon_harness ]] || fail "isolated daemon harness is missing: $daemon_harness"
for program in python3 npm node git; do
  command -v "$program" >/dev/null 2>&1 || fail "$program is required"
done
cli="$(cd -- "$(dirname -- "$cli_input")" && pwd -P)/$(basename -- "$cli_input")"
tgz="$(cd -- "$(dirname -- "$tgz_input")" && pwd -P)/$(basename -- "$tgz_input")"

umask 077
scratch="$(mktemp -d "${TMPDIR:-/tmp}/tracedecay-dashboard-package.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT

home="$scratch/home"
profile="$scratch/profile"
prefix="$profile/dashboard"
project="$scratch/project"
package_dir="$prefix/node_modules/@tracedecay/dashboard"
mkdir -p "$home" "$profile" "$project"

# Nothing inherited may redirect the CLI, npm, or the daemon at operator state.
export HOME="$home"
export USERPROFILE="$home"
export XDG_CONFIG_HOME="$home/.config"
export XDG_DATA_HOME="$home/.local/share"
export XDG_STATE_HOME="$home/.local/state"
export XDG_CACHE_HOME="$home/.cache"
export XDG_RUNTIME_DIR="$home/run"
export GH_TELEMETRY=0
export NO_COLOR=1
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_NOSYSTEM=1
unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE \
  GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
unset TRACEDECAY_DATA_DIR TRACEDECAY_GLOBAL_DB TRACEDECAY_DAEMON_SOCKET \
  TRACEDECAY_BIN TRACEDECAY_PROFILE TRACEDECAY_PROFILE_DIR TRACEDECAY_HOME \
  TRACEDECAY_DAEMON_PID TRACEDECAY_DAEMON_HARNESS_PROFILE_DIR NODE_PATH NODE_OPTIONS \
  npm_config_cache npm_config_prefix npm_config_registry npm_config_userconfig \
  npm_config_globalconfig RUST_LOG CARGO_TARGET_DIR

release="$("$cli" --version | sed -n 's/^tracedecay \([^+ ]*\).*/\1/p')"
[[ -n $release ]] || fail "could not read the release from $cli --version"

# A committed repository: the daemon's full project open needs an attached HEAD.
git -C "$project" init -q -b main
printf 'pub fn answer() -> u32 { 42 }\n' >"$project/lib.rs"
git -C "$project" add lib.rs
git -C "$project" -c user.name=TraceDecay -c user.email=tests@tracedecay.local \
  commit -q -m "fixture"

# npm runs with an empty cache and empty config files so it cannot reach a
# registry, a user setting, or a previously resolved package.
: >"$scratch/user.npmrc"
: >"$scratch/global.npmrc"
npm_env() {
  npm_config_cache="$scratch/npm-cache" \
    npm_config_userconfig="$scratch/user.npmrc" \
    npm_config_globalconfig="$scratch/global.npmrc" \
    "$@"
}

# Keep the offline installation as the source for each repair case.
npm_env npm install --offline --ignore-scripts --omit=dev --no-audit --no-fund \
  --no-update-notifier --no-global --prefix "$prefix" "$tgz" >/dev/null
[[ -f $package_dir/package.json ]] ||
  fail "npm did not install @tracedecay/dashboard under $prefix"
cp -R "$package_dir" "$scratch/pristine-package"
rm -rf "$package_dir"

installed_release="$(node -p 'require(process.argv[1]).version' "$scratch/pristine-package/package.json")"
if [[ $installed_release != "$release" ]]; then
  fail "the tarball is release $installed_release but the binary is $release; supply the matching package"
fi

echo "== release $release"
export TRACEDECAY_DAEMON_HARNESS_PROFILE_DIR="$profile"
"$daemon_harness" --bin "$cli" --ready-timeout 60 -- \
  "$0" --run "$cli" "$project" "$package_dir" "$scratch"

echo "== 7/7 a fresh daemon serves the repaired package"
"$daemon_harness" --bin "$cli" --ready-timeout 60 -- \
  "$0" --after-restart "$cli" "$project" "$package_dir" "$scratch"
echo "PASS: installed dashboard package"
