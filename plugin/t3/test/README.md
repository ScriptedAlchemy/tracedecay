# Plugin tests

Run from the TraceDecay root with Node 26. Install with `pnpm install --frozen-lockfile` and follow the [plugin build instructions](../README.md#inspect-a-worktree-and-save-a-decision) to link the pinned T3 SDK. Rstest runs the TypeScript source under Node. The federation build supplies the emitted remote for host tests.

```sh
dashboard/node_modules/.bin/tsc -p plugin/t3
pnpm exec rstest list --root plugin/t3 --filesOnly
pnpm exec rstest run --root plugin/t3 test/memory/decisionSearch.test.ts
node .github/tools/remote-canary/check-test-coverage.mjs
```

## Where to put a test

Use `test/<feature>/<name>.test.ts`. Keep reusable host, process and installation fixtures in the test root. A fixture launched directly by Node can stay in JavaScript.

| Area | Folders |
| --- | --- |
| Checkout identity, relationships and evidence | checkout, code, evidence |
| Conversations and recall | history, memory, summaries |
| Operations and execution | automation, host, providers, standalone, workers |
| UI and navigation | panels, village, journeys |
| Packaging and distribution | release |
| Models, and the steps they describe but cannot import | model |

Use `panels` for feature client and UI behavior, `village` for map and world rules, and `journeys` for walks through an installed build. Browser tests need the Playwright installation in the matching T3 checkout. Installed suites also need the selection and artifacts described in [the distribution guide](../DISTRIBUTION.md).

`journeys/realRun.test.ts` is the one test without a fixture host. It installs the packaged companion in a real `t3 serve`, lets a scripted agent edit a file through T3's provider path, and checks the agent's tools and the world in T3's own web app. A failure blocks a merge. It may use only the T3 command line, the agent's tools and the browser. Run it on Linux:

```sh
bash .github/tools/remote-canary/real-run.sh
```

## Selecting tests

A path after `--root plugin/t3` filters the default suite. For example, `pnpm exec rstest run --root plugin/t3 test/automation/` runs the automation folder. Check each suite's prerequisites before running a whole folder. Host tests use `T3_ROOT`, native cases need the engine addon, and release tests can require package archives.

Benchmarks are opt-in. Use `--include test/benchmarks/<name>.bench.ts` with the environment specified by the benchmark. The [long-run workflow](../../../.github/workflows/long-run.yml) runs the ingestion soak and the Bramblewick scale check every week.

Assign every new suite to the job that provides its dependencies in [the remote canary lists](../../../.github/tools/remote-canary/tests/) or a direct workflow step. The CI runner starts a fresh process per file and rejects empty, skipped and todo runs. Use `TEST_JOBS` to limit simultaneous files. For example, to reproduce the checks for one standalone contract, run

```sh
bash .github/tools/remote-canary/node-test.sh plugin/t3/test/standalone/cliOperationsSchema.test.ts
```
