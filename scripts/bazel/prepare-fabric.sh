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
fetch "https://releases.bazel.build/$bazel_version/release/bazel-$bazel_version-linux-arm64" /usr/local/bin/bazel 41349440c343005f0531ad128df3d3da58e39d5b50bda3eb495e186c2e0bd23b
chmod 755 /usr/local/bin/bazel
fetch "https://nodejs.org/dist/v$node_version/node-v$node_version-linux-arm64.tar.xz" /tmp/node.tar.xz 9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af
tar -xJf /tmp/node.tar.xz --strip-components=1 -C /usr/local
npm install -g --ignore-scripts --no-audit --no-fund "$pnpm_version"
bazel --batch --nohome_rc --output_user_root=/tmp/bazel fetch --repository_cache=/opt/bazel-repo-cache \
    //scripts:fabric_check_test //scripts:rust_test_environment_probe \
    //crates/tracedecay-framing:unit_test //crates/tracedecay-cli:tracedecay "$@"
cp MODULE.bazel.lock /opt/MODULE.bazel.lock
pnpm fetch --frozen-lockfile --store-dir=/opt/pnpm-store
pnpm install --offline --frozen-lockfile --store-dir=/opt/pnpm-store

# Mount the Linux packages over each workspace's node_modules only inside the guest.
mkdir -p /opt/tracedecay
find . -name node_modules -type d -prune -print | while read -r modules; do
    mkdir -p "/opt/tracedecay/$(dirname "$modules")"
    mv "$modules" "/opt/tracedecay/$modules"
done
sha256sum pnpm-lock.yaml pnpm-workspace.yaml > /opt/tracedecay/pnpm.sha256
mv /usr/local/bin/pnpm /usr/local/bin/pnpm-real
cat > /usr/local/bin/pnpm <<'PNPM'
#!/bin/bash
set -euo pipefail
if [[ -f /workspace/pnpm-lock.yaml ]]; then
    (cd /workspace && sha256sum --quiet -c /opt/tracedecay/pnpm.sha256) || {
        echo "The pnpm inputs changed. Run pnpm install in this guest or refresh with scripts/prepare-fabric." >&2
    }
    while IFS= read -r modules; do
        dest=/workspace/${modules#/opt/tracedecay/}
        [[ $(realpath -m "$dest") == "$dest" ]] || { echo "Refusing linked $dest" >&2; exit 1; }
        mkdir -p "$dest"
        mountpoint -q "$dest" || mount --bind "$modules" "$dest"
    done < <(find /opt/tracedecay -name node_modules -type d -prune -print)
fi
export pnpm_config_store_dir=/opt/pnpm-store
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
