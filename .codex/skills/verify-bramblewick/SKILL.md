---
name: verify-bramblewick
description: Run TraceDecay’s installed Bramblewick walkthroughs in Chromium with a paired T3 Code checkout. Use for desktop and touch movement, symbol rooms, saved decisions, project travel, requests, or verifying a game change with retained evidence.
---

# Verify Bramblewick

## Launch

From the TraceDecay root, use the Node and pnpm versions declared by the paired T3 checkout. The example assumes sibling repositories. Check the host revision against `.github/workflows/td-remote-t3-bazel.yml`. Use a dedicated checkout if another build needs different plugin links.

```sh
export T3_ROOT="$(cd ../t3code && pwd -P)"
walk=.agents/skills/verify-bramblewick/scripts/walk.sh
unset TD_BUILD_DIST TRACEDECAY_TOUR_WORLDS
```

For a clean checkout prepare dependencies once. Rebuild the addon after native changes. The source build links ignored plugin dependencies to this host.

```sh
pnpm install --frozen-lockfile
(cd "$T3_ROOT" && pnpm install --frozen-lockfile --filter @t3tools/monorepo --filter t3... --filter @t3tools/web... --filter @t3tools/scripts... --filter @t3tools/plugin-thread-context...)
"$T3_ROOT/apps/web/node_modules/.bin/playwright" install chromium
bazel build //engine/node:addon
node plugin/t3/build.ts "$T3_ROOT" --prepare
```

Each drive builds the remotes once, starts temporary fixture hosts, seeds test data and opens headless Chromium. No running Nightly, account or existing project is needed. One test uses a real `t3 serve` and a real agent thread instead of a fixture host: `.github/tools/remote-canary/real-run.sh`. It needs Linux, and a failure blocks a merge. The village tests install their own package. The other journeys use a separate verified distribution and its installed selection. Wait for usable controls such as **Walk Bramblewick** and the expected footpath options. A build or listening port alone proves little.

## Doctor

```sh
"$walk" doctor
```

This reads the two revisions, relevant working changes, workflow pin, runtime, browser executable, host link and native inputs. Compare the printed Node version to the requested version. If the pairing differs, record both SHAs. Reproduce on the workflow pin before claiming CI parity. The runner checks both Git heads again after testing. Avoid concurrent edits because uncommitted changes can also affect the build. A missing plugin link needs the prepare step. A missing addon needs Bazel. For an intentionally prebuilt candidate export an absolute `TD_BUILD_DIST` containing native-build.json and both federation manifests and report its provenance. Unset it to test current edits.

## Drive

```sh
"$walk" rooms
"$walk" full
```

Use the [feature map](features/README.md) to choose one focused command or run full for all seven drives. Follow [navigate-bramblewick](../navigate-bramblewick/SKILL.md) for a real checkout. Use [the canary guide](../../../plugin/t3/CANARY.md) to qualify a downloaded archive. For live verification open the installed plugin in an isolated development profile. Repeat each affected entry point with visible controls. Check the action, result and reverse path. Identify any host API simulated by the fixture.

## Evidence

The first line names a fresh directory under `TMPDIR` (fallback `/tmp`). Set `BW_EVIDENCE_ROOT` to an existing absolute directory outside the checkout for durable runs. Keep `run.log`, travel screenshots and each `travel/<case>/reads.json` when emitted, and world navigation screenshots. Rooms emits a log. Inspect failure artifacts even when the exit status is nonzero.

Before recording in T3, match the inventory digest in the loaded web manifest URL (`/federation/installed/<digest>/web/mf-manifest.json`) to the plugin’s `inventorySha256` in the installed `lock.json`. Different builds can share a release name. Save the digest and the TraceDecay and T3 revisions with each clip. Mark any build changes when joining clips. Sample actor and camera state together from the same completed frame, for example in `onAfterRender`.

Record revisions, dirty inputs, mode, viewport or input method, exact route, expected and observed destination, return state and artifact paths. Check test counts for each group. Report skips, failures, absent controls and untested surfaces explicitly. A passing fixture cannot establish production routing, live permissions or an uninterrupted walk. Keep private source and screenshots local.

## Cleanup

The tests close their browsers and temporary hosts. The helper removes its own build and installation directory on exit, including failures. Confirm the printed evidence directory still contains the log. Leave shared dependencies, supplied builds and evidence intact. For a manual tour close only the profile and processes you started.

## Helpers

`installedWorldWalk.test.ts` walks two small projects and a clone of this repository by movement keys alone, there and back. The first project stays active, so this does not cover an active-project switch. It fails on a remounted walk, a rebuilt building, a hidden canvas, a lost context or a jump between frames on screen. A failed walk leaves `<mode>-failure.json` and a last screenshot. Set `TRACEDECAY_WALK_EVIDENCE` to a directory for screenshots and frame times. CI keeps them as `bramblewick-world-walk-<sha>`. Frame times are reported without a budget. Set `TOUCH=1` for a finger, or `TRACEDECAY_WALK_CHECKOUTS` to walk real checkouts read only.

Run `"$walk" village`, `"$walk" touch`, `"$walk" rooms`, `"$walk" travel`, `"$walk" terrain`, `"$walk" stage` or `"$walk" world`. The [runner](scripts/walk.sh) uses the repository canary checker to fail skipped or pending tests. In full mode an assertion failure is retained while the other groups run. Setup failures can stop the run early.
