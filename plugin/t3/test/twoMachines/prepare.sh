#!/usr/bin/env bash
# Prepares one test machine. It writes only to its own folder in the home directory.
#   prepare.sh <ssh name> <TraceDecay commit> <companion directory> [web build directory]
# The companion must be built for that machine. The host also needs the web
# build of the pinned T3 (apps/web/dist). The client gets a test browser instead.
set -euo pipefail
ssh=${1:?ssh name} commit=${2:?TraceDecay commit} companion=${3:?companion directory} web=${4:-}
folder=${TD_PAIR_FOLDER:-td-work-td-pair}
here=$(cd "$(dirname "$0")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
t3=$(sed -n 's/^  T3_PIN_SHA: //p' "$root/.github/workflows/td-remote-t3-bazel.yml")
[[ $commit =~ ^[0-9a-f]{40}$ && $t3 =~ ^[0-9a-f]{40}$ ]]
node=${TD_PAIR_NODE:-26.14.0}
ssh -o BatchMode=yes "$ssh" "folder=$folder commit=$commit t3=$t3 node=$node browser=$([[ $web ]] && echo no || echo yes) bash -s" <<'REMOTE'
set -euo pipefail
mkdir -p ~/"$folder" && cd ~/"$folder" && W=$PWD && mkdir -p home tmp
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) platform=linux-x64 ;; Darwin-arm64) platform=darwin-arm64 ;;
  *) echo "No companion is published for $(uname -sm)." >&2; exit 1 ;;
esac
export HOME=$W/home TMPDIR=$W/tmp XDG_CACHE_HOME=$W/cache XDG_CONFIG_HOME=$W/home/.config XDG_DATA_HOME=$W/data \
  PLAYWRIGHT_BROWSERS_PATH=$W/browsers PATH=$W/node/bin:/usr/bin:/bin:/usr/sbin:/sbin
if [[ ! -x node/bin/node ]]; then
  name=node-v$node-$platform.tar.gz
  curl -fsSLO "https://nodejs.org/dist/v$node/$name"
  curl -fsSL "https://nodejs.org/dist/v$node/SHASUMS256.txt" | grep " $name\$" > sums
  if command -v sha256sum > /dev/null; then sha256sum -c sums; else shasum -a 256 -c sums; fi
  mkdir -p node && tar -xzf "$name" -C node --strip-components=1 && rm "$name" sums
fi
checkout() {
  [[ -d $1 ]] || git init -q "$1"
  [[ $(git -C "$1" rev-parse -q --verify HEAD || true) == "$3" ]] && return
  git -C "$1" fetch -q --depth 1 "https://github.com/ScriptedAlchemy/$2" "$3" && git -C "$1" checkout -qf FETCH_HEAD
}
checkout t3 t3code "$t3"
checkout td tracedecay "$commit"
manager=$(node -p 'require("./t3/package.json").packageManager')
npm install --silent --no-audit --no-fund --prefix pnpm-t3 "$manager"
(cd t3 && ../pnpm-t3/node_modules/.bin/pnpm install --frozen-lockfile --store-dir "$W/store" --filter @t3tools/monorepo \
  --filter t3... --filter @t3tools/web... --filter @t3tools/scripts... --filter @t3tools/plugin-thread-context...)
node td/plugin/t3/build.mjs "$W/t3" --prepare
[[ $browser == no ]] || t3/apps/web/node_modules/.bin/playwright install --only-shell chromium
REMOTE
rsync -a --delete "$here/" "$ssh:$folder/td/plugin/t3/test/twoMachines/"
rsync -a "$here/../pairedActivity.mjs" "$ssh:$folder/td/plugin/t3/test/"
rsync -a --delete "${companion%/}/" "$ssh:$folder/companion/"
[[ -z $web ]] || rsync -a --delete "${web%/}/" "$ssh:$folder/t3/apps/web/dist/"
echo "$ssh is ready in ~/$folder"
