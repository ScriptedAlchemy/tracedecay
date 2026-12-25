<p align="center">
  <img src="docs/assets/logo.png" alt="TraceDecay" width="300">
</p>

<h3 align="center">Semantic code intelligence for AI coding agents</h3>

<p align="center"><strong>Fewer tokens &bull; fewer tool calls &bull; local by default</strong></p>

<p align="center">
  <a href="https://github.com/ScriptedAlchemy/tracedecay/releases/latest"><img src="https://img.shields.io/github/v/release/ScriptedAlchemy/tracedecay" alt="GitHub release"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-26%2B-green.svg" alt="Node.js 26 or newer"></a>
  <img src="https://img.shields.io/badge/macOS-supported-blue.svg" alt="macOS">
  <img src="https://img.shields.io/badge/Linux-supported-blue.svg" alt="Linux">
  <img src="https://img.shields.io/badge/Windows-supported-blue.svg" alt="Windows">
</p>

TraceDecay helps you inspect a change, find callers and tests, and leave a
decision tied to the source you reviewed. You can run it from a shell, an
editor, an MCP client or the T3 host. The Effect v4 application loads its
native graph engine in process.

## Quick start

Use Git and Node.js 26 or newer.

```sh
npm install --global @tracedecay/standalone@beta
```

See the [install guide](docs/USER-GUIDE.md#installing-tracedecay) for supported platforms and installing without npm. For an unpublished build, follow the [package
instructions](plugin/t3/STANDALONE.md#build-and-install-the-standalone-cli).

Run these examples at the root of a Git checkout. Substitute a file and a
symbol in that checkout.

```sh
tracedecay --list-operations
tracedecay . src/parser.ts parse
tracedecay . --project-code '{"operation":"tests","symbol":{"name":"parse","filePath":"src/parser.ts"}}'
```

Check coverage before acting on the results. A sampled index can miss callers.
Static candidates do not prove that a test ran.

To keep a decision, choose a private SQLite file outside the checkout. Its
parent directory must exist.

```sh
tracedecay . src/parser.ts parse --history "$HOME/review.sqlite" --remember "Keep empty input valid."
tracedecay . src/parser.ts parse --history "$HOME/review.sqlite"
```

The next read compares the saved file digest and checkout with the current
source. Linked worktrees share project decisions and keep their own analysis
and conversation evidence.

## Connect a host

| Client | Start here |
| --- | --- |
| MCP | Run `tracedecay . --mcp` over stdio. Add `--history <file>` only to grant the client read access to that history. |
| Editor | Run `tracedecay . --lsp` per checkout. Open documents use full-text updates and UTF-16 positions. |
| Dashboard | Run `tracedecay . --dashboard [--history <file>]` after [installing the dashboard](docs/dashboard.md) alongside the app. |
| TypeScript | Install the [SDK](sdks/typescript/README.md) alongside the app and call `await createClient({ root, history })`. |
| External hooks | Use the [host registration instructions](plugin/README-host-bundles.md). Each session requires a capture grant. |
| T3 | Install the [TraceDecay remote](plugin/t3/README.md) on the execution host. T3 supplies identity, evidence, storage and task scope. |
| Automation | Configure [opt-in jobs and recovery](plugin/t3/AUTOMATION.md). The standalone scheduler runs in the foreground. |

## Upgrading from the Rust application

`v1.0.0-beta.141` is the last release of the Rust application. Later versions
have different commands and cannot read, import or erase its data, including
facts, sessions, savings history and the project registry. The old files stay
in place. Export what you need and remove the old hooks and service **before**
you replace it. Follow the
[upgrade steps](docs/USER-GUIDE.md#upgrade-from-the-rust-application).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the Bazel engine build, generated
contracts and focused tests. The [caller matrix](plugin/t3/CALLER-MATRIX.md)
maps each entry point to its behavioral tests.

## Origin

TraceDecay grew out of the original [CodeGraph](https://github.com/colbymchenry/codegraph) TypeScript implementation by [@colbymchenry](https://github.com/colbymchenry).

## License

See [LICENSE](LICENSE) for the MIT License.
