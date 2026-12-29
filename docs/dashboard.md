# Standalone dashboard

Use the local dashboard to browse authorized checkouts, follow verified
static routes, inspect source, and record decisions in the launch checkout.
Run it with Node.js 26 or newer and Git.

## Install the dashboard package

Choose the standalone archive for your platform and the dashboard package
from the same release. Verify the archives before installing. The release
archive contains the standalone npm package in its `package/` directory.
From a new directory with both archives available, run

```sh
tar -xzf "$STANDALONE_ARCHIVE"
npm install --offline --ignore-scripts ./package "$DASHBOARD_TARBALL"
```

If you built npm tarballs locally, install the two tarballs side by side as
described in the [SDK guide](../sdks/typescript/README.md#open-the-local-dashboard).
On Windows, extract the platform zip before installing the package.

## Start the dashboard

```sh
./node_modules/.bin/tracedecay "$CHECKOUT" --dashboard --history "$HOME/review.sqlite"
```

Open the full private URL printed by the command. Anyone with the URL and
access to the listener can read its authorized checkouts. Keep it out of logs
and chat. Omit `--history` to disable decision access. Press Ctrl+C to
close the listener.

### Where buildings are saved

The dashboard remembers where each project and file stands in Bramblewick, so
they are in the same place the next time you open it. It saves this map by
default in one private file for your account:

| Platform | File |
| --- | --- |
| macOS | `~/Library/Application Support/tracedecay/dashboard-map.sqlite` |
| Linux | `$XDG_STATE_HOME/tracedecay/dashboard-map.sqlite`, or `~/.local/state/tracedecay/dashboard-map.sqlite` when that is unset |
| Windows | `%LOCALAPPDATA%\tracedecay\dashboard-map.sqlite` |

The file holds positions, and SHA-256 digests in place of checkout and file
names, including files that have left the checkout. It has no source text, readable paths, decisions, conversations, prompts
or tool output. Someone who can read the file and already guesses a full path
could confirm the guess, so it is readable only by you.

- Pass `--dashboard-map /path/to/map.sqlite` to keep it somewhere else, outside
  every checkout you open. The dashboard creates missing folders.
- Pass `--dashboard-map off` to save nothing. Buildings can then move after a restart.
- To forget the map, close every dashboard and delete the file. Delete the
  `--history` file's copy too, if you use one, or the map returns from there.

With `--history`, that file also gets a complete copy of the map. If the two
disagree, the map file wins, and the copy only supplies places the map file
lacks. You can add, change or drop `--history` without moving anything, as long
as the map file was in use.

If the map cannot be saved, the dashboard still opens and prints one
`map-not-saved` line with the file and the reason. It never replaces a file it
cannot read. If a newer TraceDecay saved the map, the dashboard prints
`map-refused` and does not open its streets, because planning them again would
move every building. Update TraceDecay, or name another file.

Worktrees of one repository share its file positions, so a branch keeps its
buildings when it merges. A map file from a development build is brought over
once. If its worktrees had different maps, the first checkout you name wins.
The file keeps the 1,024 most recently opened checkouts, and about
64 MB of file positions. Access still comes only from the command and
`--dashboard-projects`; a saved place never opens a checkout.

What stays in place:

- A project keeps its place, a file keeps its lot, and a folder keeps its streets
  and its hill, for as long as the map remembers it. From the first beta on, nothing moves.
- A path that leaves the checkout keeps its lot reserved. Switch branches, stash,
  rebase or check out an old commit, and the path stands where it stood when it
  returns. New files are never built on a reserved lot.
- Present and departed paths together may hold twice as many lots as the most
  paths the checkout ever had at once, up to 160,000. Past that, the lots gone
  longest are given up and reused. A path that returns after that is new. The lot
  of a file that is present is never given up.

What counts as new: a renamed or moved file, and a checkout you move, copy or
clone again. Each linked worktree has its own place on the coast, and the lots
of its repository. Two dashboards on the same checkout share one map.

## Open a folder of repositories

The path you open can be a folder that is not a Git checkout. The dashboard
finds the repositories inside it and reads each one as its own checkout, with
its own revision, land and files. A checkout can also hold submodules and nested
repositories. Choose one in the **Checkout** picker, or open its entrance.

- A repository is opened only if its `.git` folder is inside its own folder, or
  its Git data names that folder. A link that leaves the folder is never followed.
- A submodule that isn't checked out keeps an entrance that says so.
- A repository that `ignoreRepositories` in the folder's `t3.json` names stays
  closed, however the file spells its path. So does a bare repository, which has
  no files checked out.
- Files of the folder itself show names and sizes. There is no revision, so they
  have no source view or code links. Hidden files and `node_modules` are left out.
- Up to 128 repositories are checked, nearest the top first. Ignored repositories
  stay closed and leave room for other checkouts. Up to 20,000 loose files are
  listed, nearest the top first.
- A repository you add appears after **Refresh checkout**. It gets new land, and
  nothing else moves.
- Withdrawing the folder withdraws every repository inside it, even when a wider
  authorized folder also holds them.

To authorize additional checkouts for this listener, pass
`--dashboard-projects /path/to/projects.json` at launch. Use absolute paths of
Git worktrees or folders in the operator-owned JSON file. For example:

```json
[
  { "root": "/repo/second-checkout", "state": "active" },
  { "root": "/repo/old-checkout", "state": "archived" }
]
```

The launch checkout is always explicitly authorized by the command. Remove
an additional checkout from the file or mark it archived to withdraw access.
This also closes every repository inside it, even one that a wider authorized
folder holds. A narrower folder or checkout with its own active entry stays open.
Use **Refresh checkout** to update the picker. Restart to admit new or
replacement checkouts, or to reopen what was archived at launch.

Open a file from the directory to read its source and available symbols.
**Read static routes** checks a bounded graph sample for the current page.
Each link shows its directed endpoints and evidence authority. Follow the
link to open the verified destination. Refresh to check for changed files.

In the launch checkout, enter a checkout-relative path and symbol and choose
**Inspect** to review direct callers, reaching tests and saved decisions.
If the file or decision revision changes, inspect again before saving.

## Walk through a checkout

Choose **Explore Bramblewick** to start on foot. To start at a particular
file, open its source and choose **Walk to file**. At the gate, choose
**Enter building** to inspect declarations and available operations.
Choose **Street** to return to the gate.

Choose **Projects** and use **Walk to checkout** to visit another authorized
checkout. Return through the same picker. **Back to source** checks the
original file, line range, and checkout again before displaying the source.
If WebGL is unavailable, use the directory and static routes in the source browser.

Choose **Open Codex recording** to read a session JSONL file in your
browser. Select **Replay** to inspect recorded outcomes. **Return to
checkout** restores the walk. The recording does not supply live activity.
Use the [T3 remote](../plugin/t3/README.md) for live residents and requests.
