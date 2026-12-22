#!/usr/bin/env bash
# Install the standalone TraceDecay application from a GitHub release.
#
# The release archive holds one verified npm package. The installer checks the
# archive's checksum and build provenance, unpacks the package into its own
# directory, proves Node can load its engine, and then points the `tracedecay`
# command at it in one rename.
set -euo pipefail

repository=${TRACEDECAY_REPOSITORY:-ScriptedAlchemy/tracedecay}
install_dir=${TRACEDECAY_INSTALL_DIR:-${XDG_BIN_HOME:-${HOME}/.local/bin}}
package_root=${TRACEDECAY_PACKAGE_DIR:-${HOME}/.local/lib/tracedecay}
requested_version=${TRACEDECAY_VERSION:-latest}
release_root="https://github.com/${repository}/releases"
entry=plugin/t3/standalone.mjs
addon=bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node

fail() {
  printf 'tracedecay installer: %s\n' "$*" >&2
  exit 1
}

for tool in curl tar git; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"
done
command -v node >/dev/null 2>&1 || fail "Node 26 or newer is required on PATH"
node_version=$(node --version)
[[ $node_version =~ ^v([0-9]+)\. && ${BASH_REMATCH[1]} -ge 26 ]] ||
  fail "Node 26 or newer is required; found ${node_version}"

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64 | Linux/amd64)
    platform=x86_64-linux
    ;;
  Linux/aarch64 | Linux/arm64)
    platform=aarch64-linux
    ;;
  Darwin/arm64 | Darwin/aarch64)
    platform=aarch64-macos
    ;;
  *)
    fail "unsupported platform: $(uname -s) $(uname -m)"
    ;;
esac

# The command must be ours to replace. An earlier Rust CLI keeps a daemon
# service, host integrations and data under ~/.tracedecay that this
# application does not read or migrate, so the operator retires it first.
launcher="${install_dir}/tracedecay"
previous=
if [[ -e $launcher || -L $launcher ]]; then
  current=$(readlink "$launcher" 2>/dev/null || true)
  if [[ $current == *node_modules/@tracedecay/standalone/* ]]; then
    fail "npm installed ${launcher}. Update it with \`npm install --global @tracedecay/standalone\`, or run \`npm uninstall --global @tracedecay/standalone\` and rerun this installer."
  fi
  previous=${current%/"$entry"}
  if [[ -d $launcher || $current != "$previous/$entry" ||
        ${previous%/*} != "$package_root" || ${previous##*/} != v*.?????? ]]; then
    fail "${launcher} is not a standalone TraceDecay install. If it is the Rust tracedecay CLI, run \`tracedecay daemon uninstall-service\` and \`tracedecay uninstall\`, then remove ${launcher} and ${install_dir}/tracedecay_sdk_node.node and rerun. Data under ~/.tracedecay stays in place and is not read by the standalone application."
  fi
fi

# release-beta.yml names prerelease archives `tracedecay-beta-<tag>-...`;
# release.yml names stable ones `tracedecay-<tag>-...`.
asset_name_for_tag() {
  local candidate=$1
  if [[ $candidate == *-beta.* ]]; then
    printf 'tracedecay-beta-%s-%s.tar.gz' "$candidate" "$platform"
  else
    printf 'tracedecay-%s-%s.tar.gz' "$candidate" "$platform"
  fi
}

# True when the releases API payload already lists both the platform archive
# and SHA256SUMS for this tag. Drafts never appear in this payload, but betas
# up to beta.142 became public before their assets were uploaded, and some still
# have none; matching on browser_download_url paths skips them. The payload is
# far larger than a pipe buffer, so piping it into `grep -q` lets the writer
# die of SIGPIPE and `pipefail` turns a match into 141; grep a here-string.
release_has_install_assets() {
  local json=$1
  local candidate=$2
  local candidate_asset=$3
  grep -Fq -- "/download/${candidate}/${candidate_asset}" <<<"$json" &&
    grep -Fq -- "/download/${candidate}/SHA256SUMS" <<<"$json"
}

# `latest` is the newest published release including prereleases. GitHub's
# `releases/latest` redirect never resolves to a prerelease. Walk recent
# releases and skip any that lack the platform archive and checksum.
# `TRACEDECAY_VERSION=stable` uses the releases/latest redirect.
case $requested_version in
  latest)
    tag=
    releases_json=$(
      curl -fsSL "https://api.github.com/repos/${repository}/releases?per_page=30"
    )
    while IFS= read -r candidate; do
      [[ -n $candidate ]] || continue
      candidate_asset=$(asset_name_for_tag "$candidate")
      if release_has_install_assets "$releases_json" "$candidate" "$candidate_asset"; then
        tag=$candidate
        break
      fi
    done < <(
      printf '%s' "$releases_json" |
        grep -o '"tag_name"[[:space:]]*:[[:space:]]*"[^"]*"' |
        cut -d'"' -f4
    )
    [[ -n $tag ]] ||
      fail "no published release has install assets for ${platform}"
    ;;
  stable)
    resolved_url=$(curl -fsSL -o /dev/null -w '%{url_effective}' "${release_root}/latest")
    tag=${resolved_url##*/}
    ;;
  *)
    tag="v${requested_version#v}"
    ;;
esac
[[ $tag =~ ^v[0-9][0-9A-Za-z.+-]*$ ]] || fail "GitHub did not return a valid release tag"

asset=$(asset_name_for_tag "$tag")
asset_root="${release_root}/download/${tag}"
tmp_dir=$(mktemp -d)
staged=
lock=
cleanup() {
  rm -rf "$tmp_dir"
  if [[ -n $staged && $(readlink "$launcher" 2>/dev/null || true) != "$staged/$entry" ]]; then
    rm -rf -- "$staged"
  fi
  if [[ -n $lock ]]; then
    rm -f "$lock/tracedecay"
    rmdir "$lock"
  fi
}
trap cleanup EXIT

for file in "$asset" SHA256SUMS; do
  curl -fsSL "${asset_root}/${file}" -o "${tmp_dir}/${file}" ||
    fail "cannot download ${file} from release ${tag}. Check that the release is public and has a build for ${platform}."
done

if ! expected=$(
  awk -v asset="$asset" '
    $2 == asset || $2 == "*" asset {
      matches += 1
      digest = $1
      fields = NF
    }
    END {
      if (matches != 1 || fields != 2) {
        exit 1
      }
      print digest
    }
  ' "${tmp_dir}/SHA256SUMS"
); then
  fail "SHA256SUMS must contain exactly one entry for ${asset}"
fi
[[ $expected =~ ^[[:xdigit:]]{64}$ ]] ||
  fail "SHA256SUMS has an invalid digest for ${asset}"
expected=$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')

if command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "${tmp_dir}/${asset}" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 "${tmp_dir}/${asset}" | awk '{print $1}')
else
  fail "sha256sum or shasum is required"
fi
[[ $actual == "$expected" ]] || fail "checksum mismatch for ${asset}"

source_sha=$(curl -fsSL -H 'Accept: application/vnd.github.sha' \
  "https://api.github.com/repos/${repository}/commits/tags/${tag}") ||
  fail "cannot resolve the source of release ${tag}"
[[ $source_sha =~ ^[[:xdigit:]]{40}$ ]] ||
  fail "GitHub did not return a valid source commit for release ${tag}"

# SHA256SUMS is uploaded to the same release as the archive, so it proves only
# that the download is intact: whoever can replace one asset can replace both.
# The release workflow's build-provenance attestation proves who built the
# archive, and gh verifies that Sigstore bundle. The accepted identities are
# the channel's release workflow, dispatched from master or run on the tag.
if [[ $tag == *-beta.* ]]; then
  signer_workflow="https://github.com/${repository}/.github/workflows/release-beta.yml"
else
  signer_workflow="https://github.com/${repository}/.github/workflows/release.yml"
fi
verify_build_provenance() {
  local identity digests digest
  for identity in "${signer_workflow}@refs/heads/master" "${signer_workflow}@refs/tags/${tag}"; do
    if digests=$(gh attestation verify "${tmp_dir}/${asset}" \
      --repo "$repository" \
      --cert-identity "$identity" \
      --cert-oidc-issuer https://token.actions.githubusercontent.com \
      --format json \
      --jq '.[].verificationResult.signature.certificate.sourceRepositoryDigest' \
      2>>"${tmp_dir}/attestation.log"); then
      while IFS= read -r digest; do
        [[ $digest =~ ^[[:xdigit:]]{40}$ ]] || continue
        # Match the retained-asset verifier: tag runs name the exact source;
        # master-dispatched builds may name a descendant workflow revision.
        if [[ $digest == "$source_sha" ]] || {
          [[ $identity == "${signer_workflow}@refs/heads/master" ]] &&
            [[ $(gh api "repos/${repository}/compare/${source_sha}...${digest}" \
              --jq .status 2>>"${tmp_dir}/attestation.log") == ahead ]]
        }; then
          printf 'Verified build provenance: %s\n' "$identity"
          return 0
        fi
      done <<<"$digests"
      printf 'Attested source does not match release %s at %s\n' \
        "$tag" "$source_sha" >>"${tmp_dir}/attestation.log"
    fi
  done
  return 1
}
if command -v gh >/dev/null 2>&1; then
  verify_build_provenance ||
    fail "the build-provenance attestation of ${asset} did not verify as ${signer_workflow}:
$(cat "${tmp_dir}/attestation.log")"
elif [[ ${TRACEDECAY_INSTALL_UNATTESTED:-} == 1 ]]; then
  printf 'tracedecay installer: WARNING: gh is not installed, so the build-provenance attestation of %s was NOT verified; only the same-release SHA256SUMS was checked (TRACEDECAY_INSTALL_UNATTESTED=1)\n' \
    "$asset" >&2
else
  fail "gh (GitHub CLI) is required to verify the build-provenance attestation of ${asset}. Install gh and run \`gh auth login\`, then rerun the installer; or set TRACEDECAY_INSTALL_UNATTESTED=1 to install with only the same-release SHA256SUMS check"
fi

mkdir -p "$install_dir" "$package_root"
# Each install owns a fresh directory; nothing points at it until the
# launcher is renamed into place.
staged=$(mktemp -d "${package_root}/${tag}.XXXXXX")
tar -xzf "${tmp_dir}/${asset}" -C "$staged" --strip-components=1 ||
  fail "cannot unpack ${asset}"
[[ -f ${staged}/package.json && -f ${staged}/${entry} && -f ${staged}/${addon} ]] ||
  fail "${asset} does not contain the standalone package"
node --input-type=module -e '
import { createRequire } from "node:module";
createRequire(import.meta.url)(process.argv[1]);
' "${staged}/${addon}" 2>"${tmp_dir}/addon.log" ||
  fail "Node ${node_version} cannot load the ${platform} engine of ${tag}: $(cat "${tmp_dir}/addon.log")"
node "${staged}/${entry}" --help >/dev/null ||
  fail "the standalone CLI of ${tag} does not start"

mkdir "$install_dir/.tracedecay.install" ||
  fail "cannot reserve $install_dir/.tracedecay.install. Check for another installer."
lock="$install_dir/.tracedecay.install"
if [[ -n $previous ]]; then
  [[ $(readlink "$launcher") == "$previous/$entry" ]] || fail "installation changed during download. Retry."
elif [[ -e $launcher || -L $launcher ]]; then
  fail "a command appeared at $launcher during download. Retry."
fi
ln -s "$staged/$entry" "$lock/tracedecay"
mv -f "$lock/tracedecay" "$launcher"
staged=
if [[ -n $previous ]]; then
  rm -rf -- "$previous"
fi
printf 'Installed tracedecay %s to %s\n' "${tag#v}" "$launcher"

case ":${PATH}:" in
  *":${install_dir}:"*) ;;
  *) printf 'Add %s to PATH to run tracedecay.\n' "$install_dir" ;;
esac
# Another copy, such as an npm one, runs instead when its directory comes first.
hash -r
found=$(command -v tracedecay || true)
if [[ -n $found && ! $found -ef $launcher ]]; then
  printf 'tracedecay installer: WARNING: PATH finds %s before %s. Remove one of them.\n' "$found" "$launcher" >&2
fi
