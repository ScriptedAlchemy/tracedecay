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

To authorize additional checkouts for this listener, pass
`--dashboard-projects /path/to/projects.json` at launch. Use absolute Git
worktree roots in the operator-owned JSON file. For example:

```json
[
  { "root": "/repo/second-checkout", "state": "active" },
  { "root": "/repo/old-checkout", "state": "archived" }
]
```

The launch checkout is always explicitly authorized by the command. Remove
an additional checkout from the file or mark it archived to withdraw access.
Use **Refresh checkout** to update the picker. Restart to admit new or
replacement checkouts.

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
