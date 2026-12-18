#!/usr/bin/env bash
# Join new outputs with attested retained assets without replacing published bytes.
# Usage: assemble-release-artifacts.sh TAG SOURCE_SHA REPO PROFILE SIGNER_WORKFLOW BUILD_REQUIRED DASHBOARD_PACKAGE
set -euo pipefail
[[ $# == 7 ]] || { echo "expected tag, source SHA, repository, profile, signer workflow, build-required and dashboard-package" >&2; exit 2; }
tag=$1 source_sha=$2 repo=$3 profile=$4 signer_workflow=$5 build_required=$6 dashboard_package=$7
case "$profile" in
  stable) prefix=tracedecay ;;
  beta) prefix=tracedecay-beta ;;
  *) echo "unknown release profile: $profile" >&2; exit 2 ;;
esac
[[ "$build_required" == true || "$build_required" == false ]]
[[ "$dashboard_package" == true || "$dashboard_package" == false ]]
test "$(git rev-parse HEAD)" = "$source_sha"
retained_dir="$(mktemp -d)"
trap 'rm -rf -- "$retained_dir"' EXIT
mkdir binaries mcpbs inventories new-inventories release-dashboard new-dashboard

gh api "repos/${repo}/releases/tags/${tag}" --jq '.assets[].name' > "$retained_dir/remote-names"
python3 .release-automation/scripts/plan-release-recovery.py \
  --manifest .github/release-targets.json --tag "$tag" --profile "$profile" \
  --execution-manifest .release-automation/.github/release-targets.json \
  --dashboard-package "$dashboard_package" \
  --asset-names "$retained_dir/remote-names" \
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
dashboard_args=()
if [[ "$dashboard_package" == true ]]; then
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
  dashboard_args=(--dashboard release-dashboard)
fi
python3 .release-automation/scripts/check-release-artifacts.py \
  --manifest .github/release-targets.json --tag "$tag" --profile "$profile" \
  --binaries binaries --mcpbs mcpbs --inventories inventories "${dashboard_args[@]}"
for bundle in mcpbs/*.mcpb; do
  platform="${bundle#mcpbs/"${prefix}-${tag}-"}"
  platform="${platform%.mcpb}"
  python3 scripts/build-mcpb.py verify \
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
(cd inventories && sha256sum -- *.spdx.json) >> SHA256SUMS
if [[ "$dashboard_package" == true ]]; then
  (cd release-dashboard && sha256sum -- *) >> SHA256SUMS
fi
# Check before uploading any assets, including recovery of a deleted dashboard file.
if grep -Fxq SHA256SUMS "$retained_dir/remote-names"; then
  gh release download "$tag" --repo "$repo" --pattern SHA256SUMS --dir "$retained_dir/assets"
  python3 - "$retained_dir/assets/SHA256SUMS" <<'PY'
import sys
from pathlib import Path
from runpy import run_path

requires_update = run_path(".release-automation/scripts/update-release-checksums.py")["requires_update"]
try:
    requires_update(Path(sys.argv[1]).read_bytes(), Path("SHA256SUMS").read_bytes())
except ValueError as error:
    raise SystemExit(str(error)) from error
PY
fi
