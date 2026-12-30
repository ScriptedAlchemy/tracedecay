# Release automation

Merging a release PR is the only manual step. It creates a tag and a draft, and
everything else follows without a dispatch, a second PR or an approval:

```text
release PR merged
  └─ Release Please: tag + draft
       ├─ Release (Beta) or Release, on master: build, verify, make the release public
       │    ├─ npm release: @tracedecay/standalone
       │    └─ T3 companion release ─┐
       └─ TraceDecay T3 remotes, on the tag: build and qualify every target
            └─ T3 companion release ─┴─ the later start publishes:
                 rehearse → npm → verify what npm serves → t3-companion.json
```

1. `Release Please` runs on pushes to `master` and proposes the next **beta
   prerelease** (`release-please-config.json`, versioning `prerelease`).
   - Opens or updates a draft release PR, then marks it ready once the
     lockfile matches the bumped manifests.
   - Bumps `.release-please-manifest.json`, `version.txt`, `Cargo.toml`,
     the T3 companion's `plugin/t3/src/schema.ts`, `Cargo.lock` and the native
     engine's `BUILD.bazel` in one commit; updates `CHANGELOG.md`.
     A second commit follows only if the generators still change something.
   - Merging the PR creates the `vX.Y.Z-beta.N` tag and a draft GitHub
     prerelease.
   - To propose a **stable** release, dispatch `Release Please` with
     `channel=stable` and the exact `version`. That run uses
     `release-please-config-stable.json` (which also bumps the TypeScript
     SDK) and opens a `chore(release): release X.Y.Z` PR. Merging it creates
     the stable tag and a draft release.
   - Its `start-release` job then dispatches the matching release workflow on
     `master` and **TraceDecay T3 remotes** on the new tag.
2. **Release (Beta)** or **Release** validates the tagged commit against `master`,
   builds and verifies the assets, and publishes the draft. It accepts runs that
   the repository's own workflows or `ScriptedAlchemy` start, and no others.
3. `npm release` runs when either release workflow has published its GitHub
   release. It publishes the application to npm from that release's files.
4. **T3 companion release** runs when the release is public and again when the
   remotes end, in either order. The first run finds the other half missing and
   stops with a notice. The second publishes the companion, or fails if no
   remotes run qualified it. See
   [the companion's release steps](../plugin/t3/DISTRIBUTION.md#publish-a-release).

GitHub runs automatic releases as `github-actions[bot]`. The runner policy gives
the restricted M1 Pro to runs that the owner starts, and to the bot only for the
Mac jobs of a release: the build and the companion's rehearsal on `master`, and the
T3 remotes of a `v*` tag. If the M1 Pro is off, those jobs wait for it. That Mac's
own start hook, `control/admit.sh` in its runner folder, checks the same rules and
refuses everything else. These dispatches use the job's own token with
`actions: write`, and no other secret.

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
  `Contents` and `Pull requests` access for release PRs, tags and drafts.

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
| `standalone`, `standalone-darwin-arm64`, `standalone-linux-x64-gnu`, `standalone-linux-arm64-gnu`, `standalone-win32-x64-msvc` | `npm-release.yml` | `npm-tracedecay-standalone` |
| `t3-companion-darwin-arm64`, `t3-companion-linux-arm64-glibc`, `t3-companion-linux-x64-glibc`, `t3-companion-win32-x64` | `t3-companion-release.yml` | `t3-companion-release` |
| `sdk` (exists) | `release.yml` | `npm-tracedecay-sdk` |

1. In the repository settings, create the environments `npm-tracedecay-standalone`
   and `t3-companion-release`, and limit them to `master`. A required
   reviewer on either one stops every release until someone approves it.
2. Use npm 11.15 or newer and sign in with `npm login` to an account that can
   publish to `@tracedecay` and has two-factor authentication.
3. Create the names. **This makes empty `0.0.0` packages public for good.**

   ```sh
   cd "$(mktemp -d)"
   for name in standalone-darwin-arm64 standalone-linux-x64-gnu standalone-linux-arm64-gnu standalone-win32-x64-msvc standalone \
     t3-companion-darwin-arm64 t3-companion-linux-arm64-glibc t3-companion-linux-x64-glibc t3-companion-win32-x64; do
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
   for name in standalone-darwin-arm64 standalone-linux-x64-gnu standalone-linux-arm64-gnu standalone-win32-x64-msvc standalone; do
     npm trust github "@tracedecay/$name" --repo ScriptedAlchemy/tracedecay \
       --file npm-release.yml --env npm-tracedecay-standalone --allow-publish --yes
     sleep 2
   done
   ```

5. Release a beta. **This makes the
   application public on npm under `beta`.** If a connection expired first, npm
   refuses the publication. Run `npm trust list` and `npm trust revoke` for that
   name, repeat step 4 and rerun the workflow.
6. After the first successful run, set Settings → Publishing access of each
   package to "Require two-factor authentication and disallow tokens".

Three companion packages still have `latest` on `44.0.0`, from a counter they
used before they took the application's version. `publish-npm-packages.mjs` lets
their first stable `1.x` release replace exactly that tag. It excludes the old
counter versions when verifying the resulting `latest` tag.

`@tracedecay/sdk` 0.1.0 has no provenance, so no workflow has published it yet.
Check its trusted publisher before the next stable release and recreate it if
it has expired. npm does not check these fields when you save them. A mistake
shows up as `ENEEDAUTH` or 404 when the job publishes.

Release PRs may modify only `.release-please-manifest.json`, `CHANGELOG.md`,
`Cargo.lock`, `Cargo.toml`, `plugin/t3/src/schema.ts`, and `version.txt`. The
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
verification code, the bundled `node_modules` and the npm packages inlined
into the two entry points. It lists what `//engine/node:addon` is built from:
its packages in this repository, Blood, the Tree-sitter runtime, each grammar
archive and the Node-API headers, with their declared licenses and the
SHA-256 of their license texts. Generation and verification refuse an
archive and MCPB with different members, and `node_modules` the manifest does
not declare. A source-tree inventory or a release-PR path policy is not
acceptance.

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
package name does not exist yet, or if a newer version already holds the tag. It
checks each tag again right before publishing, because another release can finish
meanwhile. Publications of one package family wait for each other, and each
waiting job reads the registry again when its turn comes. npm can accept a
package and show it more than ten minutes later. The script waits up to 30
minutes for each package and publishes the main package only once the registry
shows the exact bytes of every platform package. A rerun that starts earlier
waits for the accepted version. After npm shows the bytes, the publisher compares
the tag with the highest visible version in its channel. If overlapping jobs moved
the tag backward, the job fails and prints the `npm dist-tag add` command for an
npm owner to repair it. Rerunning the newest release verifies the repaired tag.
If a publish job is cancelled or times out after npm accepted a package but
before npm shows it, the next version's job cannot see that package, so the tag
can still move back; the check after upload reports this only for a job that is
still running.
If npm fails part way, repeat the workflow:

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
4. `Release Please` tags `vX.Y.Z-beta.N`, creates a draft prerelease and starts
   the releases. With `BETA_CHANNEL_ENABLED=true`, **Release (Beta)** verifies the
   uploaded archives and checksums before publishing the prerelease. The `latest`
   tag stays on the stable release.

A ready release PR also builds, installs and packages the application on the
ARM64 Linux and Windows release runners. The required `Shipped CLI build` check
fails if either does.

Release PRs and manual **TraceDecay T3 remotes** runs include Windows companion
packaging and offline installation. Other ready PRs get those checks through
**TraceDecay T3 remotes on Windows** when their changed paths match its filter.
The Windows workflow runs daily on `master`. Publication requires a separately
dispatched remotes run with successful checks and the same attempt's artifacts.

Install a published beta with `install.sh`, which resolves the newest
complete release, prereleases included:

```sh
curl -fsSL https://raw.githubusercontent.com/ScriptedAlchemy/tracedecay/master/install.sh | TRACEDECAY_VERSION=<tag> bash
```

## Stable release

Stable versions are never proposed automatically. When the current beta is
ready to ship:

```sh
gh workflow run release-please.yml --ref master -f channel=stable -f version=X.Y.Z
```

`Release Please` then opens `chore(release): release X.Y.Z` from
`release-please-config-stable.json`. Merging it starts the release, as for a beta.

`release.yml` builds and uploads the assets, publishes the release as `latest` unless a newer stable one is public,
refreshes and publishes `@tracedecay/sdk` to npm. A failed SDK
build also keeps the release a draft. The next push to `master` resumes
proposing betas above the new stable version.

## Finish a failed release

A failed build leaves the release as a draft. The public release list, the
installer and `releases/latest` do not show it. The tag exists, so
`Release Please` can already propose the next version. As `ScriptedAlchemy`, use
**Re-run failed jobs**, or start the failed workflow again for the same tag.
Every command is safe to repeat:

```sh
gh workflow run release-beta.yml         --ref master -f release_tag=vX.Y.Z-beta.N
gh workflow run release.yml              --ref master -f release_tag=vX.Y.Z
gh workflow run npm-release.yml          --ref master -f release_tag=<tag>
gh workflow run td-remote-t3-bazel.yml   --ref <tag>
gh workflow run t3-companion-release.yml --ref master -f release_tag=<tag>
```

If the remotes failed, use **Re-run all jobs** or a fresh run. Assembly takes
every target from one attempt, so rerunning only the failed jobs cannot finish it.
The release and the remotes start the workflows that depend on them.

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
version. One file is added later: `t3-companion.json`, once npm serves the
verified companion. Keep the repository's immutable releases setting off, because
it rejects uploads after publication.

These workflows finish only tags whose source contains
`plugin/t3/package-standalone.mjs`.
