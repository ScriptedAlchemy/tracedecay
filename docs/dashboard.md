# Dashboard

The dashboard is the daemon's graphical client for code intelligence,
project memory, lossless context, session history, configuration, diagnostics,
and usage. The native binary does not contain it. The UI ships as the optional
npm package `@tracedecay/dashboard`, and each profile opts in by installing
that package. CLI, MCP, and Hermes all start the same daemon-owned listener.

## Install the dashboard package

For development in this repository, [build the workspace directory](../CONTRIBUTING.md)
with `bazel build //dashboard:workspace_package`. Local tests consume the directory
directly. A release install uses the npm tarball below.

Install the package into the profile that serves the dashboard. The daemon
resolves it at `<data_dir>/dashboard/node_modules/@tracedecay/dashboard`, where
`<data_dir>` is the profile's `TRACEDECAY_DATA_DIR` (by default
`~/.tracedecay`). The package must match the running binary's exact release,
including any prerelease suffix, such as `1.0.0-beta.139`.

```bash
# From a release tarball you have already downloaded and verified:
npm install --prefix ~/.tracedecay/dashboard --ignore-scripts \
  ./tracedecay-dashboard.tgz

# Or the exact published version, once it is available on npm:
npm install --prefix ~/.tracedecay/dashboard --ignore-scripts \
  @tracedecay/dashboard@1.0.0-beta.139
```

For releases that ship the standalone dashboard, download
`tracedecay-dashboard.tgz` and `tracedecay-dashboard.tgz.sha256` from the
matching GitHub release's Assets section. Verify them with
`sha256sum -c tracedecay-dashboard.tgz.sha256` before installing with
`--ignore-scripts`. The same release includes `tracedecay-dashboard.spdx.json`.
`tracedecay update` and `tracedecay upgrade` update the native binary. Install
the dashboard package separately for each release and serving profile. T3 runs
its own plugin and does not need this package.

Each profile owns its own installation. A profile created with
`TRACEDECAY_DATA_DIR=/path/to/profile` resolves the package under
`/path/to/profile/dashboard/node_modules/@tracedecay/dashboard`.

## Start the dashboard

Start it from an enrolled repo, or pass `--path`:

```bash
tracedecay dashboard --open
tracedecay dashboard --path /path/to/enrolled/repo --open
```

The daemon validates the installed package before it binds the listener. A
refusal names one of three codes and exits non-zero:

| Code | Meaning | Repair |
|---|---|---|
| `dashboard_missing` | No `@tracedecay/dashboard` package is installed in this profile. | Install the package for this profile as shown above. |
| `dashboard_incompatible` | The installed package is for another release, or its format is not one this binary reads. | Install the package whose version equals `tracedecay --version` without the `+<commit>` suffix. |
| `dashboard_corrupt` | The installed package does not match its own manifest or digest. | Uninstall the package, then install it again from a verified tarball. |

The same codes reach MCP callers of the `tracedecay_dashboard` tool as a typed
refusal, so an agent can report the repair instead of retrying.

## Bind one project

The listener is bound to that one launch project. `$HOME` and other ambient
roots are not projects: the command refuses and names `--path`. Code search
covers only the bound project. A request that names another enrolled repo
(`?project_id=` or `/api/projects/{id}/plugins/graph/search`) fails closed with
`wrong_project` instead of returning `total=0`. A listener with no project
fails closed with `empty_scope`.

## Upgrade, repair, and restart

A running listener serves the package it validated when it started, and keeps
serving those bytes even if the files on disk change afterwards. To pick up a
repaired or upgraded package, stop the listener and start it again. A daemon
restart also stops every listener it owns.

```bash
tracedecay tool --project /path/to/enrolled/repo dashboard --args '{"action":"stop"}'
tracedecay dashboard --path /path/to/enrolled/repo
```

After `tracedecay update` or `tracedecay upgrade` moves the binary to a new
release, install the matching package version before starting the dashboard.
Until then, the start refusal reports `dashboard_incompatible` and names the
required version.

## Remove the dashboard package

```bash
npm uninstall --prefix ~/.tracedecay/dashboard --ignore-scripts @tracedecay/dashboard
```

Stop any running listener first. Afterwards, starting the dashboard reports
`dashboard_missing` and every other feature is unchanged.

## What the dashboard shows

The dashboard uses generated Rust API contracts and the same application
operations as CLI, MCP, LSP, SDK, hooks, and host integrations. Browser code
never opens TraceDecay or host storage.

Every view displays the selected project/profile scope, evidence authority,
repository and generation provenance, coverage, and receipts. Warming, partial,
unavailable, denied, cancelled, retained, and recreation-required outcomes are
distinct UI states, never a blank successful panel.

Structure views present Grafeo-backed graph and vector results supplied by the
daemon. Conversation and memory views hydrate authorized content from its owning
authority. Diagnostics are read-only; maintenance actions are explicit daemon
operations with authorization and receipts.

The dashboard binds to loopback and is intended for the local operator. It
supports keyboard navigation, screen readers, responsive layouts, reduced
motion, bounded graph rendering, and a non-graph form for selected evidence.

Loopback is reachable by every account on the machine, so each dashboard
listener mints a random access token and prints a launch URL of the form
`http://127.0.0.1:PORT/?token=…`. Opening it redirects to the tokenless path
with the token in the URL fragment, which browsers never send over the wire or
in a `Referer`. The page keeps the token in origin-scoped `sessionStorage` and
sends it as the Basic-auth password for user `tracedecay` on every API request
and on the fetch-based event stream. Scripts send the same header. The
dashboard never sets a cookie: browsers share cookies across every port of a
host, so a cookie would reach any other service on loopback. The page shell
(`/`, `/static/**`, client routes) carries no secret and is served without the
token. A request to `/api/**` without the token gets
`401 dashboard_request_unauthenticated`; a request whose `Host` or `Origin`
does not name the bound listener gets `403`.

## Code graph API

The SPA code workspace reads a project-local, bounded API over the indexed code
graph, mounted in `crates/tracedecay-dashboard-api/src/lib.rs` (see
`graph_api`).

| Route | Description |
|---|---|
| `GET /overview` | Landing analytics: totals, `nodes_by_kind`, `edges_by_kind`, `files_by_language` (extension-bucketed), `top_connected` (12 highest-degree symbols), `largest_files` (by `node_count`). |
| `GET /search?q=&limit=&offset=&project_id=` | Paginated symbol search over name, qualified name, signature, and file path (`LIKE`, escaped) **in the launch project only**. Exact-name matches rank first. Results carry full-graph `degree`. `limit` ≤ 200. A `project_id` that is not the launch project returns `domain_state: unknown` with omission reason `wrong_project` (payload null). A bound-project miss is `complete_zero_findings`, not a ready empty list. |
| `GET /node/{id}` | Single node detail: signature, doc, visibility, span (`start_line`/`end_line`/columns), complexity counters, `degree`. 404 with a `detail` body when missing. |
| `GET /node/{id}/neighbors?limit=` | Depth-1 neighborhood: `callers` / `callees` (calls edges, hydrated node rows + `degree`), raw `edges` touching the node, and `edges_by_kind` counts. |
| `GET /subgraph?node_id=&limit_nodes=&limit_edges=` | One-hop subgraph for visualization. Caps default 80 nodes / 120 edges (max 250 / 500); `capped.nodes` / `capped.edges` report truncation. Accepts `q=` instead of `node_id` (best search hit becomes the seed; a query with no hit returns an empty payload). With no seed at all it returns the **default overview slice** (`mode: "default"`): the top-degree hubs plus the edges among them, hubs with no edges to other hubs are pruned in favor of interconnected ones, and isolated nodes only fill leftover capacity (so tiny or edge-free indexes still render). Seeded responses carry `mode: "seeded"`. Nodes carry `degree` so the UI can show collapsed-neighbor counts. |
| `GET /path?from=&to=&max_depth=` | Undirected BFS shortest path between two node ids (depth default 6, max 10; visited-set capped at 20k). Returns `found`, ordered `path` ids, hydrated `nodes`, and the `edges` along the route. |

`GET /api/capabilities` advertises `features.graph: true` and lists `graph`
in `dashboards`.

## Hermes plugin and LCM diagnostics

Install Hermes through TraceDecay so the generated user plugin and its wrapper
configuration stay together:

```bash
tracedecay install --agent hermes
tracedecay doctor
```

The installer writes the plugin under `~/.hermes/plugins/tracedecay/` and
enables it through `plugins.enabled` in `~/.hermes/config.yaml`. Plugin-owned
settings live in the `plugins.tracedecay` configuration block. Hermes' own
`compression.enabled` setting is the global automatic-compaction switch; other
compression settings remain host configuration rather than TraceDecay storage
identity.

The wrapper invokes the current TraceDecay tool schema through
`tracedecay tool <name> --json --args <json>` and uses the host's real project
root or working directory for routing. The native context engine exposes
`lcm_grep`, `lcm_load_session`, `lcm_describe`, `lcm_expand`,
`lcm_expand_query`, `lcm_status`, and `lcm_doctor`; each maps to the matching
daemon-routed LCM operation.

The wrapper reads these runtime environment variables before its installed
defaults:

| Variable | Effect |
|---|---|
| `TRACEDECAY_DASHBOARD_URL` | Uses the specified existing dashboard server instead of spawning one; pass its launch URL so the wrapper can present the access token. |
| `TRACEDECAY_BIN` | Selects the `tracedecay` executable used when the wrapper starts the dashboard. |
| `TRACEDECAY_DASHBOARD_PROJECT` | Selects the project root passed to the dashboard; when unset, the wrapper uses the Hermes process working directory. |

Hermes homes and profiles never select a TraceDecay project or store. When the
wrapper starts the dashboard itself, that server is loopback-bound and inherits
Hermes dashboard-session protection. `TRACEDECAY_DASHBOARD_URL` instead accepts
an arbitrary HTTP(S) endpoint; setting it changes the network and trust
boundary, so the operator must secure that endpoint and its transport. Use the
variables only for the wrapper's runtime route, not as a store selector.

For a Hermes problem, run the doctor command first. For a session or
compression problem, inspect `lcm_status` and `lcm_doctor` (or the matching
`tracedecay_lcm_*` operation) and retain the reported coverage, retention,
payload, and provenance state. `unavailable`, `partial`, `denied`, and
`refresh_required` are diagnostic outcomes, not instructions to inspect a
database or rebuild it by hand. Authorized maintenance remains a separate
daemon operation with its own preview and receipt.
