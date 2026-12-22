#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/check-release-drift.sh [--repo PATH] [--release-version VERSION]

Fails when Cargo.toml differs from its GitHub release. Stable versions are
compared with the latest non-prerelease release; prerelease versions require
their exact prerelease tag. A draft for the exact version also counts: Release
Please creates it, and the release workflow publishes it once every build has
passed. Seeing drafts needs a GITHUB_TOKEN with contents: write.
EOF
}

repo="."
release_version=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      repo="${2:?missing value for --repo}"
      shift 2
      ;;
    --release-version)
      release_version="${2:?missing value for $1}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

cargo_toml="$repo/Cargo.toml"
local_version="$(python3 - "$cargo_toml" <<'PY'
import sys
import tomllib

with open(sys.argv[1], "rb") as handle:
    manifest = tomllib.load(handle)
# The repository root is a virtual workspace manifest with no `[package]`.
# Every member inherits `version.workspace = true`, so the released version is
# the workspace one.
print(manifest["workspace"]["package"]["version"])
PY
)"

api="https://api.github.com/repos/ScriptedAlchemy/tracedecay"

# The lookup by tag never returns drafts, so read the list.
draft_awaits_publication() {
  local page=1 releases answer
  while releases="$(curl "${curl_args[@]}" "$api/releases?per_page=100&page=$page")"; do
    answer="$(python3 -c '
import json
import sys

version = sys.argv[1]
releases = json.load(sys.stdin)
for release in releases:
    if release["draft"] and release["tag_name"] == f"v{version}" and release["prerelease"] is ("-" in version):
        print("found")
        break
else:
    print("more" if len(releases) == 100 else "absent")
' "$local_version" <<<"$releases")"
    [[ "$answer" == more ]] || break
    page=$((page + 1))
  done
  [[ "${answer:-}" == found ]] || return 1
  echo "release v$local_version is still a draft; its release workflow has not published it yet"
}

if [[ -z "$release_version" ]]; then
  curl_args=(-fsSL -A "tracedecay-release-drift-check")
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    curl_args+=(-H "Authorization: Bearer $GITHUB_TOKEN")
  fi
  release_endpoint="$api/releases/latest"
  expected_prerelease=false
  if [[ "$local_version" == *-* ]]; then
    release_endpoint="$api/releases/tags/v${local_version}"
    expected_prerelease=true
  fi
  if ! release_response="$(curl "${curl_args[@]}" "$release_endpoint")"; then
    if draft_awaits_publication; then
      exit 0
    fi
    echo "release drift detected: no GitHub release v$local_version" >&2
    exit 1
  fi
  release_version="$(python3 -c '
import json
import sys

local_version, expected_prerelease = sys.argv[1:]
release = json.load(sys.stdin)
tag = release.get("tag_name")
if not isinstance(tag, str) or not tag:
    raise SystemExit("GitHub release response has no tag_name")
if expected_prerelease == "true":
    if tag != f"v{local_version}":
        raise SystemExit(f"GitHub prerelease tag mismatch: expected v{local_version}, got {tag}")
    if release.get("draft") is not False or release.get("prerelease") is not True:
        raise SystemExit(f"GitHub prerelease v{local_version} is not published")
print(tag)
' "$local_version" "$expected_prerelease" <<<"$release_response")"
fi

release_version="${release_version#v}"

comparison="$(python3 - "$local_version" "$release_version" <<'PY'
import sys

def parse(version: str):
    main, sep, pre = version.partition("-")
    parts = tuple(int(part) for part in main.split("."))
    return parts + ((1, "") if not sep else (0, pre))

local = parse(sys.argv[1])
release = parse(sys.argv[2])
if local > release:
    print("ahead")
elif local < release:
    print("behind")
else:
    print("equal")
PY
)"

case "$comparison" in
  equal)
    echo "release versions are aligned: $local_version"
    ;;
  ahead)
    # A pinned --release-version never reaches GitHub.
    if [[ -n "${release_endpoint:-}" ]] && draft_awaits_publication; then
      exit 0
    fi
    echo "release drift detected: local Cargo.toml version $local_version is ahead of GitHub release v$release_version" >&2
    echo "Reset the unpublished release bump so release automation can recreate it, or create GitHub release v$local_version manually before merging more release changes." >&2
    exit 1
    ;;
  behind)
    echo "release drift detected: local Cargo.toml version $local_version is behind GitHub release v$release_version" >&2
    echo "Update the checkout from master before running release automation." >&2
    exit 1
    ;;
esac
