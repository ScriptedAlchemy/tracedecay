#!/bin/bash
set -euo pipefail
if [[ ! -f /.dockerenv || $PWD != /workspace || ! -f MODULE.bazel || $(uname -m) != aarch64 ]]; then
    echo "Run scripts/prepare-fabric on the submitter." >&2
    exit 1
fi
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends bash build-essential ca-certificates cmake curl file git jq libssl-dev patch perl pkg-config python3 ripgrep unzip xz-utils zip >/dev/null
rm -rf /var/lib/apt/lists/*

bazel_version=$(cat .bazelversion)
node_version=$(sed -n 's/^node.toolchain(node_version = "\([^"]*\)").*/\1/p' MODULE.bazel)
pnpm_version=$(jq -er '.packageManager | select(startswith("pnpm@"))' package.json)
fetch() {
    curl -fsSL --retry 3 "$1" -o "$2"
    echo "$3  $2" | sha256sum -c -
}
fetch "https://releases.bazel.build/$bazel_version/release/bazel-$bazel_version-linux-arm64" /usr/local/bin/bazel 5d9b8944bccfe51e6de6926299f3f66a7032d02fd8c946a91caf9f3969ed18f1
chmod 755 /usr/local/bin/bazel
fetch "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-arm64.tar.xz" /tmp/node.tar.xz 47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
tar -xJf /tmp/node.tar.xz --strip-components=1 -C /usr/local
npm install -g --ignore-scripts --no-audit --no-fund "$pnpm_version"
bazel --batch --nohome_rc --output_user_root=/tmp/bazel fetch --repository_cache=/opt/bazel-repo-cache \
    //scripts:fabric_check_test //scripts:rust_test_environment_probe \
    //crates/tracedecay-engine-node:addon //scripts:gen_builds "$@"
cp MODULE.bazel.lock /opt/MODULE.bazel.lock
# The root keeps a warm store and metadata cache, not node_modules. Each guest
# installs the workspace's own lockfile against them, as CI does.
export pnpm_config_store_dir=/opt/pnpm-store pnpm_config_cache_dir=/opt/pnpm-cache
pnpm fetch --frozen-lockfile
pnpm install --offline --frozen-lockfile
sha256sum pnpm-lock.yaml > /opt/pnpm-store/lockfile.sha256
mv /usr/local/bin/pnpm /usr/local/bin/pnpm-real
cat > /usr/local/bin/pnpm <<'PNPM'
#!/bin/bash
set -euo pipefail
export pnpm_config_store_dir=/opt/pnpm-store pnpm_config_cache_dir=/opt/pnpm-cache
# Install before run and exec whenever node_modules does not match the lockfile.
export pnpm_config_verify_deps_before_run=install
offline=
if ! awk '$2 == "00000000" {found=1} END {exit !found}' /proc/net/route; then
    export pnpm_config_offline=true
    offline=" This guest has no network, so the install fails on a package missing from the store."
fi
# The first call in a guest prepares the workspace.
if [[ -f /workspace/pnpm-lock.yaml ]] && mkdir /opt/tracedecay 2>/dev/null; then
    # Guest-private node_modules keep Linux packages off a live checkout. pnpm
    # copies into them, which on the root's overlay beats hard links by minutes.
    while IFS= read -r importer; do
        dest=/workspace/$importer/node_modules
        dest=${dest/\/.\//\/}
        [[ $(realpath -m "$dest") == "$dest" ]] || { echo "Refusing linked $dest" >&2; exit 1; }
        mkdir -p "$dest" "/opt/tracedecay$dest"
        mount --bind "/opt/tracedecay$dest" "$dest"
    done < <(awk '/^importers:/{f=1;next} f&&/^[^ ]/{f=0} f&&/^  [^ ]/{sub(/^  /,"");sub(/:$/,"");print}' \
        /workspace/pnpm-lock.yaml | sort -u)
    (cd /workspace && sha256sum --status -c /opt/pnpm-store/lockfile.sha256 2>/dev/null) ||
        echo "fabric: this root's pnpm store predates pnpm-lock.yaml; run scripts/prepare-fabric to refresh it.$offline" >&2
fi
exec /usr/local/bin/pnpm-real "$@"
PNPM
mv /usr/local/bin/bazel /usr/local/bin/bazel-real
cat > /usr/local/bin/bazel <<'BAZEL'
#!/bin/bash
set -euo pipefail
if [[ -f /workspace/MODULE.bazel && ! -e /workspace/MODULE.bazel.lock ]]; then
    cp -n /opt/MODULE.bazel.lock /workspace/MODULE.bazel.lock
fi
exec /usr/local/bin/bazel-real "$@"
BAZEL
chmod 755 /usr/local/bin/{pnpm,bazel}
cd /
rm -rf /workspace /tmp/bazel /tmp/node.tar.xz /root/.npm /root/.cache /root/.local /root/.cargo
mkdir /workspace
