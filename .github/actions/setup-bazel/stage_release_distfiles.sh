#!/usr/bin/env bash
set -euo pipefail

# Bazel accepts a staged file only when it matches the checksum in the
# dependency rule or registry and otherwise tries the configured source.
distdir=${1:?expected a runner-private distdir}

stage_asset() {
  local repo=$1 id=$2 name=$3
  # Hosted runners share unauthenticated API quotas. Read the job token only
  # for the fixed GitHub API origin. Curl drops Authorization on a redirect
  # to the release storage host, and the header stays off the command line.
  local api_header=''
  if [[ -n ${GH_TOKEN:-} ]]; then
    api_header="Authorization: Bearer $GH_TOKEN"
  fi
  local partial="$distdir/$name.partial"
  if curl --proto '=https' --proto-redir '=https' --header @- --fail --silent --show-error --location \
      --connect-timeout 5 --max-time 30 --header 'Accept: application/octet-stream' \
      --output "$partial" "https://api.github.com/repos/$repo/releases/assets/$id" <<< "$api_header"; then
    mv -- "$partial" "$distdir/$name"
  else
    rm -f -- "$partial"
    printf '::notice::Release API unavailable for %s; Bazel will use its configured source.\n' "$name"
  fi
}

# The same rules_python archive is required by Bazel on every host.
stage_asset bazel-contrib/rules_python 744869973 rules_python-2.5.1.tar.gz

if [[ "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == X64 ]]; then
  # hermetic_launcher release binaries-20261025, for Linux x86-64 tools.
  stage_asset hermeticbuild/hermetic-launcher 674976726 finalize-stub-x86_64-linux
  stage_asset hermeticbuild/hermetic-launcher 674976728 runfiles-stub-x86_64-linux
fi

# The ARM64 GNU cargo-bazel needs a newer glibc than the Ubuntu 22.04 release runner.
# Only a release builds on that runner, so check the pin on every host. Otherwise a
# rules_rust update passes its pull request and breaks the next ARM64 release.
# Recovery loads this action from a sparse checkout of the workflow revision.
# The source being built, including its module and toolchain pins, is at the workspace root.
module="${GITHUB_WORKSPACE:?}/MODULE.bazel"
if [[ ! -r "$module" ]]; then
  echo '::error::Cannot read MODULE.bazel in the source checkout.'
  exit 1
fi
rules_rust=0.76.2
if ! grep -Fqx "bazel_dep(name = \"rules_rust\", version = \"$rules_rust\")" "$module"; then
  printf '::error::MODULE.bazel no longer uses rules_rust %s. Update the version, release asset ID and SHA-256 in %s.\n' \
    "$rules_rust" '.github/actions/setup-bazel/stage_release_distfiles.sh'
  exit 1
fi
if [[ "$RUNNER_OS" == Linux && "$RUNNER_ARCH" == ARM64 ]]; then
  generator=cargo-bazel-aarch64-unknown-linux-musl
  stage_asset bazelbuild/rules_rust 918172122 "$generator"
  {
    echo "CARGO_BAZEL_GENERATOR_URL=https://github.com/bazelbuild/rules_rust/releases/download/$rules_rust/$generator"
    echo 'CARGO_BAZEL_GENERATOR_SHA256=3a39a501806edd52c811c5b75e852ea8329789d5836075dcf200de2982fe4505'
  } >> "$GITHUB_ENV"
fi
