#!/usr/bin/env bash
set -euo pipefail

usage() {
    cat <<'EOF'
usage: scripts/agent-worktree.sh <path> [-b <branch>] [<start-point>]

Create a linked Git worktree, lock it as an active agent lane, and install its
npm packages. Prints the unlock+remove one-liner for the owning lane.
EOF
}

die() {
    echo "agent-worktree: $*" >&2
    exit 1
}

caller_cwd="$PWD"
script_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

path=""
branch=""
start_point=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        -h | --help)
            usage
            exit 0
            ;;
        -b)
            [[ $# -ge 2 ]] || {
                usage >&2
                exit 2
            }
            branch="$2"
            shift 2
            ;;
        -*)
            echo "agent-worktree: unknown argument: $1" >&2
            usage >&2
            exit 2
            ;;
        *)
            if [[ -z "$path" ]]; then
                path="$1"
            elif [[ -z "$start_point" ]]; then
                start_point="$1"
            else
                echo "agent-worktree: unexpected argument: $1" >&2
                usage >&2
                exit 2
            fi
            shift
            ;;
    esac
done

if [[ -z "$path" ]]; then
    usage >&2
    exit 2
fi

if [[ "$path" != /* ]]; then
    path="$caller_cwd/$path"
fi
if [[ -d "$(dirname -- "$path")" ]]; then
    path="$(cd -- "$(dirname -- "$path")" && pwd)/$(basename -- "$path")"
fi

cd -- "$script_root"

add_args=(worktree add)
if [[ -n "$branch" ]]; then
    add_args+=(-b "$branch")
fi
add_args+=("$path")
if [[ -n "$start_point" ]]; then
    add_args+=("$start_point")
fi
git "${add_args[@]}"

worktree="$(cd -- "$path" && pwd)"

(cd -- "$worktree" && pnpm install --frozen-lockfile)

git worktree lock "$worktree" --reason "active agent lane"

echo "Worktree created and locked: $worktree"
echo "Installed JavaScript workspace dependencies with pnpm"
echo
echo "When this lane is finished, unlock and remove the exact path:"
echo "  git worktree unlock $worktree && git worktree remove $worktree"
