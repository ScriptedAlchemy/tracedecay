# Standalone dashboard

Use the local dashboard to read a symbol's source, inspect direct callers
and reaching tests, and record a decision against the displayed file.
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
access to the listener can use the selected checkout. Keep it out of logs
and chat. Omit `--history` to disable decision access. Press Ctrl+C to
close the listener.

Enter a checkout-relative path and symbol, then choose **Inspect**. Review
the source, coverage and citations before choosing **Save decision**.
If the file or decision revision changes, inspect again before saving.
To use another checkout, stop the server and launch it with that path.

The standalone dashboard serves this review workflow. Use the
[T3 remote](../plugin/t3/README.md) for host activity and the Squad view.
The old daemon HTTP routes, profile administration and session diagnostics
are retired.
