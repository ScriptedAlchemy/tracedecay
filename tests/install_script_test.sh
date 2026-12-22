#!/usr/bin/env bash
# Behavior of install.sh against staged release fixtures. curl, gh, uname and
# node are stubs, so the test needs no network and no particular Node.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
INSTALLER="$ROOT/install.sh"
ENTRY=plugin/t3/standalone.mjs
ADDON=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node

bash -n "$INSTALLER"

tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT
mkdir -p "$tmpdir/bin" "$tmpdir/home"
install_dir=$tmpdir/home/.local/bin
package_root=$tmpdir/home/.local/lib/tracedecay

BETA_TAG=v9.8.7-beta.1
BETA_ASSET="tracedecay-beta-${BETA_TAG}-x86_64-linux.tar.gz"
STABLE_TAG=v9.8.7
STABLE_ASSET="tracedecay-${STABLE_TAG}-x86_64-linux.tar.gz"
# A Rust CLI release: a flat archive without the standalone package.
RUST_TAG=v9.8.6-beta.1
RUST_ASSET="tracedecay-beta-${RUST_TAG}-x86_64-linux.tar.gz"
# A newer prerelease that became public without assets, as beta.142 did.
INCOMPLETE_TAG=v9.8.8-beta.1
# A newer draft. Only a maintainer's token lists it, under a URL without its tag.
DRAFT_TAG=v9.8.9-beta.1

# stage_release VERSION ASSET SUMS [ADDON]: a release archive in the layout the
# release workflows repack from the npm package.
stage_release() {
  local version=$1 asset=$2 sums=$3 addon_bytes=${4:-loadable}
  local source="$tmpdir/source-$version"
  rm -rf "$source"
  mkdir -p "$source/package/$(dirname "$ENTRY")" "$source/package/$(dirname "$ADDON")"
  printf '{"name":"@tracedecay/standalone","version":"%s"}\n' "$version" >"$source/package/package.json"
  printf '#!/usr/bin/env node\n// tracedecay %s\n' "$version" >"$source/package/$ENTRY"
  chmod 0755 "$source/package/$ENTRY"
  printf '%s\n' "$addon_bytes" >"$source/package/$ADDON"
  tar -czf "$tmpdir/$asset" -C "$source" package
  (cd "$(dirname "$tmpdir/$asset")" && sha256sum "$(basename "$asset")" >"$tmpdir/$sums")
}

# Runs the installed command with the stub node, as an agent host would.
installed_command() {
  PATH="$tmpdir/bin:$PATH" "$install_dir/tracedecay"
}

stage_release 9.8.7-beta.1 "$BETA_ASSET" SHA256SUMS
stage_release 9.8.7 "$STABLE_ASSET" STABLE_SHA256SUMS
mkdir "$tmpdir/rust"
printf '#!/usr/bin/env bash\nprintf "tracedecay 9.8.6-beta.1\\n"\n' >"$tmpdir/rust/tracedecay"
chmod +x "$tmpdir/rust/tracedecay"
tar -czf "$tmpdir/$RUST_ASSET" -C "$tmpdir/rust" tracedecay
(cd "$tmpdir" && sha256sum "$RUST_ASSET" >RUST_SHA256SUMS)

release_json() {
  local tag=$1 asset=$2 path=${3:-$1}
  printf '{"tag_name":"%s","prerelease":true,"assets":[' "$tag"
  printf '{"browser_download_url":"https://github.com/ScriptedAlchemy/tracedecay/releases/download/%s/%s"},' "$path" "$asset"
  printf '{"browser_download_url":"https://github.com/ScriptedAlchemy/tracedecay/releases/download/%s/SHA256SUMS"}]}' "$path"
}
printf '[%s,{"tag_name":"%s","prerelease":true,"assets":[]},%s,%s]\n' \
  "$(release_json "$DRAFT_TAG" "tracedecay-beta-${DRAFT_TAG}-x86_64-linux.tar.gz" untagged-0a1b2c3d4e5f)" \
  "$INCOMPLETE_TAG" "$(release_json "$BETA_TAG" "$BETA_ASSET")" \
  "$(release_json "$STABLE_TAG" "$STABLE_ASSET")" >"$tmpdir/releases.json"

cat >"$tmpdir/bin/uname" <<'SH'
#!/usr/bin/env bash
case "${1:-}" in
  -m) printf 'x86_64\n' ;;
  *) printf 'Linux\n' ;;
esac
SH

cat >"$tmpdir/bin/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
output= url= write_out=
while (($#)); do
  case "$1" in
    -o) output=$2; shift 2 ;;
    -w) write_out=$2; shift 2 ;;
    http*) url=$1; shift ;;
    *) shift ;;
  esac
done
case "$url" in
  */commits/tags/v9.8.7-beta.1) printf '%s\n' "${TEST_SOURCE_SHA:-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb}" ;;
  */commits/tags/v9.8.7) printf '%s\n' cccccccccccccccccccccccccccccccccccccccc ;;
  */commits/tags/v9.8.6-beta.1) printf '%s\n' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  */api.github.com/repos/*/releases*) cat "$TEST_RELEASES_JSON" ;;
  */releases/latest)
    [[ -n $write_out ]] || exit 2
    printf '%s' 'https://github.com/ScriptedAlchemy/tracedecay/releases/tag/v9.8.7'
    ;;
  */download/v9.8.7-beta.1/SHA256SUMS) cp "$TEST_CHECKSUMS" "$output" ;;
  */download/v9.8.7/SHA256SUMS) cp "$TEST_ROOT/STABLE_SHA256SUMS" "$output" ;;
  */download/v9.8.6-beta.1/SHA256SUMS) cp "$TEST_ROOT/RUST_SHA256SUMS" "$output" ;;
  */download/v9.8.7-beta.1/*.tar.gz) cp "$TEST_ARCHIVE" "$output" ;;
  */download/*/*.tar.gz) cp "$TEST_ROOT/${url##*/}" "$output" ;;
  *) exit 2 ;;
esac
SH

# Stands in for Node 26. It loads an addon whose bytes are `loadable`, and
# runs a fixture entry by printing its version comment.
cat >"$tmpdir/bin/node" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  --version) printf '%s\n' "${TEST_NODE_VERSION:-v26.15.1}" ;;
  --input-type=module)
    [[ $(cat "$4") == loadable ]] || { printf 'invalid ELF header\n' >&2; exit 1; }
    ;;
  *)
    script=$1
    shift
    if [[ ${1:-} == --help ]]; then
      printf 'Usage: tracedecay <checkout> <operation>\n'
    else
      sed -n 's,^// ,,p' "$script"
    fi
    ;;
esac
SH

mkdir -p "$tmpdir/gh-bin" "$tmpdir/no-gh"
# Stands in for `gh attestation verify`: records each invocation and accepts
# only a certificate identity listed in GH_ACCEPTED_IDENTITIES.
cat >"$tmpdir/gh-bin/gh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${GH_LOG:?}"
if [[ ${1:-} == api ]]; then
  printf 'diverged\n'
  exit 0
fi
case ${3:-} in
  *tracedecay-beta-v9.8.7-beta.1-*) digest=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;
  *tracedecay-v9.8.7-*) digest=cccccccccccccccccccccccccccccccccccccccc ;;
  *tracedecay-beta-v9.8.6-beta.1-*) digest=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ;;
  *) exit 2 ;;
esac
identity=
while (($#)); do
  case "$1" in
    --cert-identity) identity=$2; shift 2 ;;
    *) shift ;;
  esac
done
while IFS= read -r accepted; do
  if [[ -n $accepted && $identity == "$accepted" ]]; then
    printf '%s\n' "${GH_ATTESTED_SOURCE:-$digest}"
    exit 0
  fi
done <<<"${GH_ACCEPTED_IDENTITIES:-}"
printf 'Error: verifying with issuer "sigstore.dev"\n' >&2
exit 1
SH
chmod +x "$tmpdir/bin/"* "$tmpdir/gh-bin/gh"

# The installer runs on a PATH of these stubs and the system tools it needs,
# so a gh or node on the host PATH cannot decide the outcome.
mkdir -p "$tmpdir/tools"
for tool in bash env cat cp install tar gzip grep cut mktemp rm awk tr sha256sum shasum \
  mkdir rmdir mv sed head readlink ln dirname git; do
  if tool_path=$(command -v "$tool"); then
    ln -s "$tool_path" "$tmpdir/tools/$tool"
  fi
done

gh_log=$tmpdir/gh.log
BETA_SIGNER=https://github.com/ScriptedAlchemy/tracedecay/.github/workflows/release-beta.yml
STABLE_SIGNER=https://github.com/ScriptedAlchemy/tracedecay/.github/workflows/release.yml

run_installer() {
  HOME="$tmpdir/home" \
  PATH="$tmpdir/bin:${INSTALLER_GH_DIR:-$tmpdir/gh-bin}:$tmpdir/tools" \
  GH_LOG="$gh_log" \
  GH_ATTESTED_SOURCE="${INSTALLER_ATTESTED_SOURCE:-}" \
  GH_ACCEPTED_IDENTITIES="${INSTALLER_ACCEPTED_IDENTITIES-${BETA_SIGNER}@refs/heads/master
${STABLE_SIGNER}@refs/tags/${STABLE_TAG}
${BETA_SIGNER}@refs/tags/${RUST_TAG}}" \
  TEST_ROOT="$tmpdir" \
  TEST_RELEASES_JSON="${INSTALLER_RELEASES_JSON:-$tmpdir/releases.json}" \
  TEST_ARCHIVE="${INSTALLER_ARCHIVE:-$tmpdir/${BETA_ASSET}}" \
  TEST_CHECKSUMS="${INSTALLER_CHECKSUMS:-$tmpdir/SHA256SUMS}" \
  TEST_SOURCE_SHA="${INSTALLER_SOURCE_SHA:-}" \
  TEST_NODE_VERSION="${INSTALLER_NODE_VERSION:-}" \
    "$@"
}

expect_failure() {
  local message=$1 log="$tmpdir/failure.log"
  shift
  if run_installer "$@" >"$log" 2>&1; then
    echo "installer unexpectedly succeeded; expected: $message" >&2
    exit 1
  fi
  if ! grep -Fq -- "$message" "$log"; then
    echo "installer failed without: $message" >&2
    cat "$log" >&2
    exit 1
  fi
}

# Every package directory under the package root, one per line.
installed_packages() {
  (cd "$package_root" && ls -A)
}

reset_install() {
  rm -rf "$tmpdir/home/.local"
  : >"$gh_log"
}

verify_args() {
  printf -- '--repo ScriptedAlchemy/tracedecay --cert-identity %s --cert-oidc-issuer https://token.actions.githubusercontent.com' "$1"
  printf ' --format json --jq .[].verificationResult.signature.certificate.sourceRepositoryDigest'
}

# The newest complete release installs as a command that runs the package.
reset_install
run_installer "$INSTALLER" >"$tmpdir/beta-install.log"
[[ "$(installed_command)" == "tracedecay 9.8.7-beta.1" ]]
[[ "$(readlink "$install_dir/tracedecay")" == "$package_root/${BETA_TAG}."*"/$ENTRY" ]]
[[ "$(installed_packages)" == "${BETA_TAG}."* ]]
[[ $(wc -l <"$gh_log") -eq 1 ]]
[[ $(cat "$gh_log") == "attestation verify "*"/${BETA_ASSET} $(verify_args "${BETA_SIGNER}@refs/heads/master")" ]]
grep -Fqx "Verified build provenance: ${BETA_SIGNER}@refs/heads/master" "$tmpdir/beta-install.log"
grep -Fqx "Installed tracedecay 9.8.7-beta.1 to $install_dir/tracedecay" "$tmpdir/beta-install.log"
beta_package=$(installed_packages)

# A second installer must not replace the command or remove a staged package.
mkdir "$install_dir/.tracedecay.install" "$package_root/v9.8.7.active"
expect_failure 'another installer' env TRACEDECAY_VERSION=stable "$INSTALLER"
[[ "$(installed_command)" == "tracedecay 9.8.7-beta.1" ]]
rmdir "$install_dir/.tracedecay.install"

# Switching to the stable channel replaces the command and removes the
# earlier package directory; no old copy is kept.
: >"$gh_log"
run_installer env TRACEDECAY_VERSION=stable "$INSTALLER" >"$tmpdir/stable-install.log"
[[ "$(installed_command)" == "tracedecay 9.8.7" ]]
rmdir "$package_root/v9.8.7.active"
[[ "$(installed_packages)" == "${STABLE_TAG}."* ]]
[[ ! -e "$package_root/$beta_package" ]]
[[ $(sed -n 1p "$gh_log") == "attestation verify "*"/${STABLE_ASSET} $(verify_args "${STABLE_SIGNER}@refs/heads/master")" ]]
[[ $(sed -n 2p "$gh_log") == "attestation verify "*"/${STABLE_ASSET} $(verify_args "${STABLE_SIGNER}@refs/tags/${STABLE_TAG}")" ]]
grep -Fqx "Verified build provenance: ${STABLE_SIGNER}@refs/tags/${STABLE_TAG}" "$tmpdir/stable-install.log"
stable_package=$(installed_packages)

# Reinstalling the same release also leaves exactly one package directory.
run_installer env TRACEDECAY_VERSION=stable "$INSTALLER" >/dev/null
[[ "$(installed_packages)" == "${STABLE_TAG}."* && "$(installed_packages)" != "$stable_package" ]]
[[ "$(installed_command)" == "tracedecay 9.8.7" ]]
stable_package=$(installed_packages)

# Each refusal below leaves the working install exactly as it was.
assert_stable_install_intact() {
  [[ "$(installed_command)" == "tracedecay 9.8.7" ]]
  [[ "$(installed_packages)" == "$stable_package" ]]
  [[ "$(ls -A "$install_dir")" == tracedecay ]]
}

# A Rust CLI release has no standalone package.
expect_failure "${RUST_ASSET} does not contain the standalone package" \
  env TRACEDECAY_VERSION="$RUST_TAG" "$INSTALLER"
assert_stable_install_intact

# Neither a draft nor an empty release has a public download, even by name.
for tag in "$DRAFT_TAG" "$INCOMPLETE_TAG"; do
  expect_failure "cannot download tracedecay-beta-${tag}-x86_64-linux.tar.gz from release ${tag}." \
    env TRACEDECAY_VERSION="$tag" "$INSTALLER"
  assert_stable_install_intact
done

# An engine Node cannot load (wrong libc or architecture) is caught before
# the command moves.
mkdir "$tmpdir/unloadable"
stage_release 9.8.7-beta.1 "unloadable/$BETA_ASSET" unloadable/SHA256SUMS broken
INSTALLER_ARCHIVE="$tmpdir/unloadable/$BETA_ASSET" INSTALLER_CHECKSUMS="$tmpdir/unloadable/SHA256SUMS" \
  expect_failure "cannot load the x86_64-linux engine of ${BETA_TAG}: invalid ELF header" "$INSTALLER"
assert_stable_install_intact

INSTALLER_NODE_VERSION=v24.4.0 expect_failure "Node 26 or newer is required; found v24.4.0" "$INSTALLER"
assert_stable_install_intact

# An unrelated source cannot authorize the tag, and neither can a missing one.
INSTALLER_ATTESTED_SOURCE=eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee \
  expect_failure 'Attested source does not match release' "$INSTALLER"
INSTALLER_SOURCE_SHA=invalid expect_failure 'GitHub did not return a valid source commit' "$INSTALLER"
INSTALLER_ACCEPTED_IDENTITIES="" expect_failure \
  "the build-provenance attestation of ${BETA_ASSET} did not verify as ${BETA_SIGNER}:" "$INSTALLER"
grep -Fq 'Error: verifying with issuer "sigstore.dev"' "$tmpdir/failure.log"
INSTALLER_GH_DIR="$tmpdir/no-gh" expect_failure \
  "gh (GitHub CLI) is required to verify the build-provenance attestation of ${BETA_ASSET}." "$INSTALLER"
assert_stable_install_intact

printf '%064d  %s\n' 0 "$BETA_ASSET" >"$tmpdir/mismatched-SHA256SUMS"
INSTALLER_CHECKSUMS="$tmpdir/mismatched-SHA256SUMS" expect_failure "checksum mismatch for ${BETA_ASSET}" "$INSTALLER"
cat "$tmpdir/SHA256SUMS" "$tmpdir/SHA256SUMS" >"$tmpdir/duplicate-SHA256SUMS"
INSTALLER_CHECKSUMS="$tmpdir/duplicate-SHA256SUMS" \
  expect_failure "SHA256SUMS must contain exactly one entry for ${BETA_ASSET}" "$INSTALLER"
printf 'not-a-digest  %s\n' "$BETA_ASSET" >"$tmpdir/invalid-SHA256SUMS"
INSTALLER_CHECKSUMS="$tmpdir/invalid-SHA256SUMS" \
  expect_failure "SHA256SUMS has an invalid digest for ${BETA_ASSET}" "$INSTALLER"
assert_stable_install_intact

# The explicit checksum-only path says what it skipped.
INSTALLER_GH_DIR="$tmpdir/no-gh" run_installer env TRACEDECAY_INSTALL_UNATTESTED=1 "$INSTALLER" \
  >/dev/null 2>"$tmpdir/unattested-optin.log"
[[ "$(installed_command)" == "tracedecay 9.8.7-beta.1" ]]
grep -Fq "WARNING: gh is not installed, so the build-provenance attestation of ${BETA_ASSET} was NOT verified" \
  "$tmpdir/unattested-optin.log"

# A command the installer does not own is never replaced. The Rust CLI and
# its binding stay byte for byte, with instructions to retire them first.
for kind in rust directory foreign-link; do
  reset_install
  mkdir -p "$install_dir"
  case $kind in
    rust)
      cp "$tmpdir/rust/tracedecay" "$install_dir/tracedecay"
      printf 'sdk binding\n' >"$install_dir/tracedecay_sdk_node.node"
      ;;
    directory) mkdir "$install_dir/tracedecay" ;;
    foreign-link) ln -s "$tmpdir/rust/tracedecay" "$install_dir/tracedecay" ;;
  esac
  before=$(cd "$install_dir" && ls -lA)
  expect_failure "$install_dir/tracedecay is not a standalone TraceDecay install." "$INSTALLER"
  grep -Fq 'tracedecay daemon uninstall-service' "$tmpdir/failure.log"
  grep -Fq 'Data under ~/.tracedecay stays in place' "$tmpdir/failure.log"
  [[ "$(cd "$install_dir" && ls -lA)" == "$before" ]]
  [[ ! -e $package_root ]]
  [[ ! -s $gh_log ]]
done

# npm links its command from the same directory when its prefix is ~/.local.
reset_install
npm_package="$tmpdir/home/.local/lib/node_modules/@tracedecay/standalone"
mkdir -p "$install_dir" "$npm_package/$(dirname "$ENTRY")"
printf 'npm copy\n' >"$npm_package/$ENTRY"
ln -s "../lib/node_modules/@tracedecay/standalone/$ENTRY" "$install_dir/tracedecay"
expect_failure "npm installed $install_dir/tracedecay. Update it with" "$INSTALLER"
[[ "$(cat "$install_dir/tracedecay")" == "npm copy" && ! -e $package_root ]]

# A copy that PATH finds first still runs after this install, so name it.
reset_install
mkdir "$tmpdir/earlier"
printf '#!/bin/sh\n' >"$tmpdir/earlier/tracedecay"
chmod +x "$tmpdir/earlier/tracedecay"
INSTALLER_GH_DIR="$tmpdir/earlier:$tmpdir/gh-bin" run_installer "$INSTALLER" >/dev/null 2>"$tmpdir/shadowed.log"
grep -Fqx "tracedecay installer: WARNING: PATH finds $tmpdir/earlier/tracedecay before $install_dir/tracedecay. Remove one of them." \
  "$tmpdir/shadowed.log"
[[ "$(installed_command)" == "tracedecay 9.8.7-beta.1" ]]

# The live releases payload is hundreds of KB of pretty-printed lines. With the
# asset URLs near the front and many lines after them, an early-exiting matcher
# fed by a pipe leaves the writer to die of SIGPIPE under pipefail.
write_large_releases() {
  local path=$1 assets=$2
  {
    printf '[\n  {\n    "tag_name": "%s",\n    "prerelease": true,\n' "$BETA_TAG"
    printf '    "assets": [%s],\n    "padding": [\n' "$assets"
    printf '      "%064d",\n' $(seq 16000)
    printf '      ""\n    ]\n  }\n]\n'
  } >"$path"
  (($(wc -c <"$path") > 1048576))
}
write_large_releases "$tmpdir/large-releases.json" "$(
  printf '{"browser_download_url": "https://github.com/ScriptedAlchemy/tracedecay/releases/download/%s/%s"},' \
    "$BETA_TAG" "$BETA_ASSET"
  printf '{"browser_download_url": "https://github.com/ScriptedAlchemy/tracedecay/releases/download/%s/SHA256SUMS"}' \
    "$BETA_TAG"
)"
reset_install
INSTALLER_RELEASES_JSON="$tmpdir/large-releases.json" run_installer "$INSTALLER" >/dev/null
[[ "$(installed_command)" == "tracedecay 9.8.7-beta.1" ]]
write_large_releases "$tmpdir/large-releases-without-assets.json" ""
reset_install
INSTALLER_RELEASES_JSON="$tmpdir/large-releases-without-assets.json" \
  expect_failure "no published release has install assets for x86_64-linux" "$INSTALLER"
[[ ! -e $install_dir/tracedecay ]]

# Hosts exec the command while it is replaced. Every sample must resolve to
# a complete package: the old one or the new one, never a missing entry.
reset_install
run_installer env TRACEDECAY_VERSION=stable "$INSTALLER" >/dev/null
(
  while [[ ! -e $tmpdir/stop-sampling ]]; do
    "$tmpdir/bin/node" "$install_dir/tracedecay" 2>/dev/null || echo missing
  done
) >"$tmpdir/replace-samples" &
sampler=$!
until [[ -s $tmpdir/replace-samples ]]; do sleep 0.01; done
run_installer "$INSTALLER" >/dev/null
sleep 0.2
touch "$tmpdir/stop-sampling"
wait "$sampler"
[[ "$(installed_command)" == "tracedecay 9.8.7-beta.1" ]]
grep -qx 'tracedecay 9.8.7' "$tmpdir/replace-samples"
grep -qx 'tracedecay 9.8.7-beta.1' "$tmpdir/replace-samples"
if grep -vx -e 'tracedecay 9.8.7' -e 'tracedecay 9.8.7-beta.1' "$tmpdir/replace-samples" | sort | uniq -c | grep .; then
  echo "installer exposed an incomplete command while replacing it" >&2
  exit 1
fi
[[ "$(ls -A "$install_dir")" == tracedecay ]]
echo "install script tests passed"
