# Release automation

TraceDecay releases from `master` on two channels with one publication
authority:

1. `Release Please` runs on pushes to `master` and proposes the next **beta
   prerelease** (`release-please-config.json`, versioning `prerelease`).
   - Opens or updates a draft release PR, then marks it ready once the
     lockfile matches the bumped manifests.
   - Bumps `.release-please-manifest.json`, `version.txt`, `Cargo.toml`,
     `server.json`, and `Cargo.lock`; updates `CHANGELOG.md`.
   - Merging the PR creates the `vX.Y.Z-beta.N` tag and a draft GitHub
     prerelease. `Release (Beta)` fills the draft with
     `tracedecay-beta-<tag>-<platform>` assets and publishes it.
   - A **stable** release is a deliberate act: dispatch `Release Please` with
     `channel=stable` and the exact `version`. That run uses
     `release-please-config-stable.json` (which also bumps the TypeScript
     SDK) and opens a `chore(release): release X.Y.Z` PR; merging it creates
     the tag and a draft release, then dispatches `Release` on the `master`
     run ref.
2. `Release` runs when `Release Please` dispatches it for the stable tag.
   - Builds one standalone package for each release target and repacks it as
     the platform archive and MCPB.
   - Uploads release assets, checksums, and `install.sh` to the draft, then
     publishes it.
   - Updates the in-repository `server.json` MCP registry manifest.
   - Builds, conformance-tests, and publishes the TypeScript SDK
     (`@tracedecay/sdk`) to npm after the GitHub release is public.
3. `npm release` runs when either release workflow has published its GitHub
   release. It publishes the application to npm from that release's files.

Release packaging decision (owner, 2026-08-07, extended to npm 2026-12-21): the
application ships through GitHub Release assets and npm; the TypeScript SDK
ships through npm on the stable release trigger; crates.io publication waits until crate naming and structure are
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
  draft exists.

npm publication is tokenless: no npm secret exists anywhere in the repository
or its workflows. Every publish job authenticates through npm trusted publishing
(OIDC), it holds `id-token: write`, and the pinned npm CLI (12.2.0, above the
11.5.1 trusted-publishing floor; Node 26, above the 22.14.0 floor)
exchanges the GitHub OIDC token for a short-lived publish credential itself.
Provenance is attached automatically by trusted publishing. No
`NPM_TOKEN`/`NODE_AUTH_TOKEN`, `registry-url`, or `.npmrc` auth may be added
to the publish job: a configured token shadows the OIDC exchange.

## First npm publication (owner)

A trusted publisher can only be added to a package that exists, and it expires
if no publication uses it within two days. A maintainer therefore creates each
name once by hand and connects it just before its first release. npm always gives
the first version of a package the `latest` tag, so the placeholder below says
where to find the beta. No release ever moves `latest` to a prerelease.

| Packages | Workflow | Environment |
| --- | --- | --- |
| `standalone`, `standalone-darwin-arm64`, `standalone-linux-x64`, `standalone-linux-arm64`, `standalone-win32-x64` | `npm-release.yml` | `npm-tracedecay-standalone` |
| `t3-companion-darwin-arm64`, `t3-companion-linux-x64-glibc`, `t3-companion-win32-x64` | `t3-companion-release.yml` | `t3-companion-release` |
| `sdk` (exists) | `release.yml` | `npm-tracedecay-sdk` |

1. In the repository settings, create the environments `npm-tracedecay-standalone`
   and `t3-companion-release`. Limit them to `master` and add yourself as a
   required reviewer to approve each publication.
2. Use npm 11.15 or newer and sign in with `npm login` to an account that can
   publish to `@tracedecay` and has two-factor authentication.
3. Create the names. **This makes empty `0.0.0` packages public for good.**

   ```sh
   cd "$(mktemp -d)"
   for name in standalone-darwin-arm64 standalone-linux-x64 standalone-linux-arm64 standalone-win32-x64 standalone \
     t3-companion-darwin-arm64 t3-companion-linux-x64-glibc t3-companion-win32-x64; do
     mkdir "$name"
     cat > "$name/package.json" <<JSON
   {"name":"@tracedecay/$name","version":"0.0.0","license":"MIT","description":"Placeholder. Releases follow.","repository":{"type":"git","url":"git+https://github.com/ScriptedAlchemy/tracedecay.git"}}
   JSON
     (cd "$name" && npm publish --access public)
   done
   npm deprecate @tracedecay/standalone@0.0.0 "No stable release yet. Install @tracedecay/standalone@beta."
   ```

4. Within two days before the first release of each group, connect it. This
   publishes nothing. The companion names use `--file t3-companion-release.yml
   --env t3-companion-release` instead.

   ```sh
   for name in standalone-darwin-arm64 standalone-linux-x64 standalone-linux-arm64 standalone-win32-x64 standalone; do
     npm trust github "@tracedecay/$name" --repo ScriptedAlchemy/tracedecay \
       --file npm-release.yml --env npm-tracedecay-standalone --allow-publish --yes
     sleep 2
   done
   ```

5. Release a beta. Approve the `npm-tracedecay-standalone` job. **This makes the
   application public on npm under `beta`.** If a connection expired first, npm
   refuses the publication. Run `npm trust list` and `npm trust revoke` for that
   name, repeat step 4 and rerun the workflow.
6. After the first successful run, set Settings → Publishing access of each
   package to "Require two-factor authentication and disallow tokens".

`@tracedecay/sdk` 0.1.0 has no provenance, so no workflow has published it yet.
Check its trusted publisher before the next stable release and recreate it if
it has expired. npm does not check these fields when you save them. A mistake
shows up as `ENEEDAUTH` or 404 when the job publishes.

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

## npm packages of the application

`build-standalone` turns the tested tarball into two npm packages: the platform
package with the same files, and the small `@tracedecay/standalone` that depends
on every platform package at its exact version. It installs both from a loopback
registry and queries a real checkout. `.github/release-targets.json` lists which
packages each target ships. The Linux x64 build supplies the main package. The
other builds test their own copy of the same sources.

The packages are release files like the archives. Before the release becomes
public, assembly checks that each platform package equals its archive except for
`package.json`, and that the main package pins all of them. `npm-release.yml`
then downloads them from the public release, verifies their attestations and
publishes those bytes: platform packages first, the main package last. A
prerelease takes the `beta` tag, a stable version takes `latest`.

`scripts/publish-npm-packages.mjs` does every npm publication, including the SDK
and the T3 companion. It compares all versions before publishing any, skips a
version that already has the same bytes, and stops if one has other bytes, if a
package name does not exist yet, or if a newer version already holds the tag. If
npm fails part way, repeat the workflow:

```sh
gh workflow run npm-release.yml --ref master -f release_tag=vX.Y.Z-beta.N
```

npm provenance names `npm-release.yml` on `master`, which published the package.
The attestation of the release file names the workflow that built it.

## SDK release boundary

The TypeScript SDK (`@tracedecay/sdk`) is a release artifact: `release.yml`
publishes it to npm on the stable release trigger. Every Cargo workspace
package remains private (`publish = false`).

The TypeScript SDK bundles the Effect HTTP transport. The unprivileged build
verifies code generation, typechecks the SDK, runs its loopback tests, and
tests the exact SDK tarball against the standalone package and dashboard
package built from the release source. The protected publish
job depends on that build and on the published GitHub release. It verifies the artifact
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
4. `Release Please` tags `vX.Y.Z-beta.N` and creates a draft prerelease. Only
   people with write access can see it.
5. `Release Please` dispatches `release-beta.yml` on `master` for that tag. It
   builds, attests, and uploads `tracedecay-beta-<tag>-<platform>` archives
   plus `SHA256SUMS` to the draft. It compares the size and SHA-256 that GitHub
   stored for every file with the verified files, then publishes the release
   once (never marked `latest`).

A ready release PR also builds, installs and packages the application on the
ARM64 Linux and Windows release runners. The required `Shipped CLI build` check
fails if either does.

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
`release-please-config-stable.json`. Merging it creates a draft release.
`release.yml` builds and uploads the assets, publishes the release as `latest`,
refreshes `server.json`, and publishes `@tracedecay/sdk` to npm. A failed SDK
build also keeps the release a draft. The next push to `master` resumes
proposing betas above the new stable version.

## Finish a failed release

A failed build leaves the release as a draft. The public release list, the
installer and `releases/latest` do not show it. The tag exists, so
`Release Please` can already propose the next version. To finish the draft, use
**Re-run failed jobs**, or dispatch the workflow again from `master`:

```sh
gh workflow run release-beta.yml --ref master -f release_tag=vX.Y.Z-beta.N
gh workflow run release.yml --ref master -f release_tag=vX.Y.Z
```

Use the same command if `Release Please` created the draft but dispatched no
build. In that case, also check `RELEASE_PLZ_TOKEN` and the `actions: write`
job permission.

A rerun verifies the provenance of each stored file it keeps and builds the
rest. An archive, its MCPB and its npm packages always come from one build, so
if any is missing, all are replaced. If the source itself is broken, ship the next
version. Leave the draft and its tag alone until then, because the version drift
check looks for them.

A run stops without publishing when:

- the tag, or the commit recorded in the draft, is not the release source. Never
  move a release tag;
- more than one release uses the tag. Delete the extra drafts;
- the draft holds a file that is not part of the release.

A public release is final. A rerun compares it with the verified files and
changes nothing. If files are missing, as with `v1.0.0-beta.142`, ship the next
version. This also lets the repository turn on immutable releases, which reject
uploads after publication.

These workflows finish only tags whose source contains
`plugin/t3/package-standalone.mjs`.
