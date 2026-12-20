# Release automation

TraceDecay releases from `master` on two channels with one publication
authority:

1. `Release Please` runs on pushes to `master` and proposes the next **beta
   prerelease** (`release-please-config.json`, versioning `prerelease`).
   - Opens or updates a draft release PR, then marks it ready once the
     lockfile matches the bumped manifests.
   - Bumps `.release-please-manifest.json`, `version.txt`, `Cargo.toml`,
     `server.json`, and `Cargo.lock`; updates `CHANGELOG.md`.
   - Merging the PR creates the `vX.Y.Z-beta.N` tag and a GitHub prerelease,
     which `Release (Beta)` turns into `tracedecay-beta-<tag>-<platform>`
     assets.
   - A **stable** release is a deliberate act: dispatch `Release Please` with
     `channel=stable` and the exact `version`. That run uses
     `release-please-config-stable.json` (which also bumps the TypeScript
     SDK) and opens a `chore(release): release X.Y.Z` PR; merging it publishes
     a full release, then dispatches `Release` on the `master` run ref.
2. `Release` runs when `Release Please` dispatches it for the stable tag.
   - Builds one standalone package for each release target and repacks it as
     the platform archive and MCPB.
   - Uploads release assets, checksums, and `install.sh`.
   - Updates the in-repository `server.json` MCP registry manifest.
   - Builds, conformance-tests, and publishes the TypeScript SDK
     (`@tracedecay/sdk`) to npm, gated on the release
     verification job.

Release packaging decision (owner, 2026-08-07): the application ships through
GitHub Release assets; the TypeScript SDK ships through npm on the same release
trigger; crates.io publication waits until crate naming and structure are
settled. Neither workflow runs `cargo publish`, and no crates.io publish step
may be added before that decision.

## Required GitHub setup

Set repository Actions workflow permissions to allow write access:

```bash
gh api \
  --method PUT \
  repos/ScriptedAlchemy/tracedecay/actions/permissions/workflow \
  -f default_workflow_permissions=write \
  -F can_approve_pull_request_reviews=true
```

Add these repository secrets:

- `RELEASE_PLZ_TOKEN`: fine-grained PAT or GitHub App token with read/write
  `Contents` and `Pull requests` access. The existing secret name is retained
  for compatibility. `Release Please` uses its job-scoped `actions: write`
  `GITHUB_TOKEN` only to dispatch the asset workflow on `master` after that
  release exists.
npm publication is tokenless: no npm secret exists anywhere in the repository
or its workflows. The publish job authenticates through npm trusted publishing
(OIDC), it holds `id-token: write`, and the pinned npm CLI (12.2.0, above the
11.5.1 trusted-publishing floor; Node 26, above the 22.14.0 floor)
exchanges the GitHub OIDC token for a short-lived publish credential itself.
Provenance is attached automatically by trusted publishing. No
`NPM_TOKEN`/`NODE_AUTH_TOKEN`, `registry-url`, or `.npmrc` auth may be added
to the publish job: a configured token shadows the OIDC exchange.

## One-time npm trusted publisher setup (owner, before the first release)

npm's trusted publisher is configured in the settings of an existing package,
so each brand-new package needs a one-time manual seed publish (an interactive
`npm publish` by a maintainer with 2FA) before its trusted publisher can be
added. Use the reviewed SDK tarball from the release build. On npmjs.com under
Package → Settings → Trusted publishing, add a GitHub Actions publisher with
exactly:

- Organization or user: `ScriptedAlchemy`
- Repository: `tracedecay`
- Workflow filename: `release.yml` (filename only, extension included)
- Environment name: `npm-tracedecay-sdk`
- Allowed actions: `npm publish`

All fields are case-sensitive and unvalidated at save time; mismatches only
surface as `ENEEDAUTH`/404 at publish time, the publish job names this
configuration in its failure message. Only GitHub-hosted runners are
supported (the job uses `ubuntu-latest`). After the first successful OIDC
publish, set Package → Settings → Publishing access to "Require two-factor
authentication and disallow tokens" so trusted publishing is the only publish
path. On the GitHub side, create the `npm-tracedecay-sdk` environment with
required reviewers if release-time approval is wanted; the environment gates
review, while authentication itself is the OIDC workflow identity.

Release PRs may modify only `.release-please-manifest.json`, `CHANGELOG.md`,
`Cargo.lock`, `Cargo.toml`, `server.json`, and `version.txt`. The
read-only `Release PR integrity` workflow loads its guard from the trusted base
commit, not from the proposed release branch. If a reviewed release PR must
carry another change, apply the `release-extra-files-approved` label; tracked
files that are also ignored remain forbidden.

## Release artifact acceptance

The ship path (`release-beta.yml`, `release.yml`) publishes the standalone
application. Each target job runs `.github/actions/build-standalone` on the
release source. It builds the native engine addon with Bazel and packs
`@tracedecay/standalone` with `plugin/t3/package-standalone.mjs`. The package
carries Node entry points, a bundled Effect runtime and the engine addon,
whose SHA-256 is pinned at pack time and recorded in `package.json`. The job
refuses a package built from a modified checkout. It then installs that exact
tarball offline with npm in an empty home and exercises the CLI, history, MCP
and LSP from the installed copy.

`.github/actions/package-release` repacks the members of that one tarball,
byte for byte and in a fixed order, as
`<prefix>-<tag>-<platform>.tar.gz|zip` (members under `package/`) and as the
MCPB (members under `server/`). Either repack refuses a package whose name,
version, entry point or addon digest differs from the release. The MCPB runs
`node server/plugin/t3/standalone.mjs <checkout> --mcp` against the directory
the user picks. The action launches that command from the built bundle,
initializes MCP and lists the four read-only tools.

Each target's SPDX inventory names the archive, the MCPB and the package
inside them. It lists every package member with SHA-1 and SHA-256, the SPDX
verification code, the Rust closure of `//crates/tracedecay-engine-node`, the
bundled `node_modules` and the npm packages inlined into the two entry
points. Generation and verification refuse an archive and MCPB with different
members, and `node_modules` the manifest does not declare. A source-tree
inventory or a release-PR path policy is not acceptance.

Rust workspace crates remain unpublished. There is no packaged-crate
reconstruction or downstream Cargo consumer acceptance path. Bazel builds
and tests the supported feature graph directly; source-package publication
requires a separate product decision with a real consumer.

Archive and MCPB verification stays attached to the exact release assets;
SDK conformance stays attached to the npm tarball.

Host install, update, and uninstall journeys, and recorded native host
events as historical-ingestion evidence, stay product contracts. They do
not block a beta or stable asset upload.

## SDK release boundary

The TypeScript SDK (`@tracedecay/sdk`) is a release artifact: `release.yml`
publishes it to npm on the stable release trigger. Every Cargo workspace
package remains private (`publish = false`).

The TypeScript SDK bundles the Effect HTTP transport. The unprivileged build
verifies code generation, typechecks the SDK, runs its loopback tests, and
tests the exact SDK tarball against the standalone package and dashboard
package built from the release source. The protected publish
job depends on that build and on release verification. It verifies the artifact
digest and publishes through tokenless npm trusted publishing (OIDC and
provenance) with the digest-pinned npm CLI.
Missing schemas or mounted routes remain explicit unavailable entries in the
binding registry; they are not compared against a separate manually
maintained HTTP operation set.

The SDK package version lives in `sdks/typescript/package.json` and is
independent of the daemon version; bump it in ordinary PRs. A prerelease SDK
version (containing `-`) publishes under the `beta` dist-tag, mirroring the
beta release convention; stable versions take `latest`. Re-running the
workflow for a tag whose SDK version is already on the registry is a
byte-verified no-op; identical version with different bytes fails and
requires an SDK version bump. The `scripts/check-sdk-publish-workflow.py`
gate (run by SDK conformance CI) enforces this job isolation.

## Normal release flow (beta)

1. Merge feature/fix PRs into `master`.
2. `Release Please` opens or updates the `chore(release): release
   X.Y.Z-beta.N` PR.
3. Review the generated version and changelog, then merge.
4. `Release Please` tags `vX.Y.Z-beta.N` and publishes a GitHub prerelease
   (never marked `latest`).
5. `Release Please` dispatches `release-beta.yml` on `master` for that
   immutable tag; it builds, attests, and uploads `tracedecay-beta-<tag>-<platform>` archives plus `SHA256SUMS`.

Install a published beta with `install.sh`, which resolves the newest
complete release, prereleases included:

```sh
curl -fsSL https://raw.githubusercontent.com/ScriptedAlchemy/tracedecay/master/install.sh | TRACEDECAY_VERSION=<tag> bash
```

## Stable release (manual)

Stable versions are never proposed automatically. When the current beta is
ready to ship:

```sh
gh workflow run release-please.yml --ref master -f channel=stable -f version=X.Y.Z
```

`Release Please` then opens `chore(release): release X.Y.Z` from
`release-please-config-stable.json`. Merging it publishes a full GitHub
Release, and `release.yml` builds and uploads the assets, refreshes
`server.json`, marks the release `latest`, and publishes `@tracedecay/sdk` to
npm once release verification passes. The next push to `master` resumes
proposing betas above the new stable version.

## Manual recovery

If the GitHub Release is created but the binary artifact workflow does not run,
check whether `RELEASE_PLZ_TOKEN` and the `actions: write` job permission are
configured. For recovery, dispatch the workflow from `master` and pass the
immutable tag as `release_tag`:

```sh
gh workflow run release-beta.yml --ref master -f release_tag=vX.Y.Z-beta.N
gh workflow run release.yml --ref master -f release_tag=vX.Y.Z
```
Recovery verifies every retained archive or MCPB against its GitHub attestation,
exact tag SHA, and signer workflow, then builds only targets with missing
assets. It never rebuilds an uploaded artifact to compare bytes from a later
runner or linker.

These workflows recover only tags whose source contains
`plugin/t3/package-standalone.mjs`. An earlier tag shipped the Rust CLI; its
published assets stay as they are, and the run stops before building
anything. Recover such a tag by dispatching the workflow from the revision
that built it.
