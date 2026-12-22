#!/usr/bin/env bash
# Join new outputs with the attested files a draft already holds.
# Usage: assemble-release-artifacts.sh TAG SOURCE_SHA REPO PROFILE SIGNER_WORKFLOW BUILD_REQUIRED
set -euo pipefail
[[ $# == 6 ]] || { echo "expected tag, source SHA, repository, profile, signer workflow and build-required" >&2; exit 2; }
tag=$1 source_sha=$2 repo=$3 profile=$4 signer_workflow=$5 build_required=$6
case "$profile" in
  stable) prefix=tracedecay ;;
  beta) prefix=tracedecay-beta ;;
  *) echo "unknown release profile: $profile" >&2; exit 2 ;;
esac
[[ "$build_required" == true || "$build_required" == false ]]
test "$(git rev-parse HEAD)" = "$source_sha"
retained_dir="$(mktemp -d)"
trap 'rm -rf -- "$retained_dir"' EXIT
mkdir binaries mcpbs npm inventories new-inventories release-dashboard new-dashboard

release_state="$(python3 .release-automation/scripts/release-draft.py state \
  --repo "$repo" --tag "$tag" --source-sha "$source_sha" --profile "$profile" \
  --asset-names "$retained_dir/remote-names")"
python3 .release-automation/scripts/plan-release-recovery.py \
  --manifest .github/release-targets.json --tag "$tag" --profile "$profile" \
  --execution-manifest .release-automation/.github/release-targets.json \
  --release-state "$release_state" --asset-names "$retained_dir/remote-names" \
  --retained-output "$retained_dir/names" --github-output "$retained_dir/planner-output"
mkdir "$retained_dir/assets"
.release-automation/scripts/verify-retained-release-assets.sh \
  --tag "$tag" --repo "$repo" --signer-workflow "$signer_workflow" \
  --source-digest "$source_sha" \
  --signer-ref "refs/tags/${tag}" --signer-ref refs/heads/master \
  --asset-names "$retained_dir/names" --download-dir "$retained_dir/assets"
while IFS= read -r asset; do
  [[ -z "$asset" ]] && continue
  case "$asset" in
    tracedecay-dashboard.tgz | tracedecay-dashboard.tgz.sha256 | tracedecay-dashboard.spdx.json) ;;
    tracedecay-standalone*.tgz) cp "$retained_dir/assets/$asset" "npm/$asset" ;;
    *.mcpb) cp "$retained_dir/assets/$asset" "mcpbs/$asset" ;;
    *.spdx.json) cp "$retained_dir/assets/$asset" "inventories/$asset" ;;
    *) cp "$retained_dir/assets/$asset" "binaries/$asset" ;;
  esac
done < "$retained_dir/names"
if [[ "$build_required" == true ]]; then
  shopt -s nullglob
  for artifact in new-binaries/"${prefix}"-*; do
    destination="binaries/$(basename "$artifact")"
    [[ -e "$destination" ]] || cp "$artifact" "$destination"
  done
  for artifact in new-mcpbs/*.mcpb; do
    destination="mcpbs/$(basename "$artifact")"
    [[ -e "$destination" ]] || cp "$artifact" "$destination"
  done
  # Every target packs the main package, but only the listed one ships it.
  jq -r --arg version "${tag#v}" \
    '.include[] | . as $target | (.npm // [])[] | "\($target.name) tracedecay-\(.)-\($version).tgz"' \
    .github/release-targets.json > "$retained_dir/npm-names"
  while read -r platform package; do
    [[ -e "npm/$package" || ! -d "new-npm/npm-packages-$platform" ]] || cp "new-npm/npm-packages-$platform/$package" "npm/$package"
  done < "$retained_dir/npm-names"
  for scope in new-inventory-scopes/*.json; do
    [[ -f "$scope" ]] || continue
    platform="$(jq -r '.platform' "$scope")"
    archive_format="$(jq -r --arg platform "$platform" \
      '.include[] | select(.name == $platform) | .archive' .github/release-targets.json)"
    archive="${prefix}-${tag}-${platform}.${archive_format}"
    mcpb="${prefix}-${tag}-${platform}.mcpb"
    inventory="${prefix}-${tag}-${platform}.spdx.json"
    if [[ -e "inventories/$inventory" ]]; then
      continue
    fi
    python3 .release-automation/scripts/generate-release-inventory.py document \
      --source-root . \
      --scope "$scope" \
      --archive "binaries/$archive" \
      --mcpb "mcpbs/$mcpb" \
      --tag "$tag" \
      --source-sha "$source_sha" \
      --source-epoch "$(git show -s --format=%ct "$source_sha")" \
      --repository "$repo" \
      --output "new-inventories/$inventory"
    cp "new-inventories/$inventory" "inventories/$inventory"
  done
fi
archive=tracedecay-dashboard.tgz
if [[ -f "$retained_dir/assets/$archive" ]]; then
  cp "$retained_dir/assets/$archive" release-dashboard/
else
  cp "dashboard-build/$archive" release-dashboard/
fi
# Use the tag's generator and lockfile so an older inventory is stable on rerun.
python3 scripts/generate-release-inventory.py dashboard \
  --archive "release-dashboard/$archive" --tag "$tag" --source-sha "$source_sha" \
  --source-epoch "$(git show -s --format=%ct "$source_sha")" \
  --output release-dashboard/tracedecay-dashboard.spdx.json
(cd release-dashboard && sha256sum -- "$archive" > "$archive.sha256")
if [[ -d dashboard-build ]]; then
  diff -qr release-dashboard dashboard-build
fi
for artifact in release-dashboard/*; do
  name="$(basename "$artifact")"
  if [[ -f "$retained_dir/assets/$name" ]]; then
    cmp "$artifact" "$retained_dir/assets/$name"
  else
    cp "$artifact" new-dashboard/
  fi
done
python3 .release-automation/scripts/check-release-artifacts.py \
  --manifest .github/release-targets.json --tag "$tag" --profile "$profile" \
  --binaries binaries --mcpbs mcpbs --npm npm --inventories inventories --dashboard release-dashboard
if [[ -n "$(ls npm)" ]]; then
  python3 .release-automation/scripts/npm-release-packages.py verify \
    --manifest .github/release-targets.json --tag "$tag" --prefix "$prefix" --npm npm --archives binaries
fi
for bundle in mcpbs/*.mcpb; do
  platform="${bundle#mcpbs/"${prefix}-${tag}-"}"
  platform="${platform%.mcpb}"
  python3 .release-automation/scripts/build-mcpb.py verify \
    --bundle "$bundle" --version "${tag#v}" --platform "$platform"
done
for inventory in inventories/*.spdx.json; do
  platform="${inventory#inventories/"${prefix}-${tag}-"}"
  platform="${platform%.spdx.json}"
  archive_format="$(jq -r --arg platform "$platform" \
    '.include[] | select(.name == $platform) | .archive' .github/release-targets.json)"
  python3 .release-automation/scripts/generate-release-inventory.py verify \
    --inventory "$inventory" \
    --archive "binaries/${prefix}-${tag}-${platform}.${archive_format}" \
    --mcpb "mcpbs/${prefix}-${tag}-${platform}.mcpb"
done

(cd binaries && sha256sum -- "$prefix"-*) > SHA256SUMS
(cd mcpbs && sha256sum -- *.mcpb) >> SHA256SUMS
if [[ -n "$(ls npm)" ]]; then
  (cd npm && sha256sum -- *.tgz) >> SHA256SUMS
fi
(cd inventories && sha256sum -- *.spdx.json) >> SHA256SUMS
(cd release-dashboard && sha256sum -- *) >> SHA256SUMS
