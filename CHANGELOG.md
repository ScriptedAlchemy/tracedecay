# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0-beta.142](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.141...v1.0.0-beta.142) (2026-12-21)


### Features

* **dev:** add --live and --output to scripts/dev ([#5461](https://github.com/ScriptedAlchemy/tracedecay/issues/5461)) ([65db347](https://github.com/ScriptedAlchemy/tracedecay/commit/65db3473eabcd32a6023dd68bcbacb3e4c8330b4))
* **scripts:** let Fabric Span place pooled PR checks ([#5467](https://github.com/ScriptedAlchemy/tracedecay/issues/5467)) ([93f4ae0](https://github.com/ScriptedAlchemy/tracedecay/commit/93f4ae027bcb2b401e81ee314215b7c4c251baa1))
* **scripts:** run open PRs' Linux checks across the Fabric fleet ([#5459](https://github.com/ScriptedAlchemy/tracedecay/issues/5459)) ([b8ce745](https://github.com/ScriptedAlchemy/tracedecay/commit/b8ce7455cbb7ebefcbb3a7bc9a14d4d81480089c))
* ship the shared Effect application and retire the Rust daemon ([#5434](https://github.com/ScriptedAlchemy/tracedecay/issues/5434)) ([8a58656](https://github.com/ScriptedAlchemy/tracedecay/commit/8a58656fe5b572083c4813a297c970e0c62c3293))
* **t3:** land Effect v4 standalone, automation and world integration ([#5405](https://github.com/ScriptedAlchemy/tracedecay/issues/5405)) ([20b9fe5](https://github.com/ScriptedAlchemy/tracedecay/commit/20b9fe534976580fbda810a70db3f68e682221cc))


### Bug Fixes

* **automation:** fence scheduler ticks on writer loss ([#5452](https://github.com/ScriptedAlchemy/tracedecay/issues/5452)) ([bf46ea4](https://github.com/ScriptedAlchemy/tracedecay/commit/bf46ea4a413c81f4a9951085cf25d46bd541dc25))
* **bramblewick:** connect project shores and surveyed terraces ([#5447](https://github.com/ScriptedAlchemy/tracedecay/issues/5447)) ([45b909d](https://github.com/ScriptedAlchemy/tracedecay/commit/45b909dd6e9239deaf61441c4183b735df2fd0e0))
* **bramblewick:** expose the map view with its presented frame ([#5458](https://github.com/ScriptedAlchemy/tracedecay/issues/5458)) ([a42b826](https://github.com/ScriptedAlchemy/tracedecay/commit/a42b8262cc335843e7f78fae4e7c918d9e7fab9c))
* **dashboard:** preserve SSE delivery across reconnects and refreshes ([#5462](https://github.com/ScriptedAlchemy/tracedecay/issues/5462)) ([aa8b359](https://github.com/ScriptedAlchemy/tracedecay/commit/aa8b359b8d80a1455d8dfe6ff752245c81923949))
* **deps:** update dependency electron to v45 ([#5428](https://github.com/ScriptedAlchemy/tracedecay/issues/5428)) ([dd0c577](https://github.com/ScriptedAlchemy/tracedecay/commit/dd0c5773d4f768814859f30fbdc78a0abd43d217))
* **dev:** install the checkout's lockfile in each guest ([#5466](https://github.com/ScriptedAlchemy/tracedecay/issues/5466)) ([421c275](https://github.com/ScriptedAlchemy/tracedecay/commit/421c275271cce76883a9cae6003c9448b34f59f6))
* **mockups:** load graph profile exports at runtime ([#5446](https://github.com/ScriptedAlchemy/tracedecay/issues/5446)) ([841a0c3](https://github.com/ScriptedAlchemy/tracedecay/commit/841a0c3f41adf0786d25d6a0540de8c476e9d251))
* **scripts:** keep the logs of tests that failed in a guest ([#5464](https://github.com/ScriptedAlchemy/tracedecay/issues/5464)) ([9012df1](https://github.com/ScriptedAlchemy/tracedecay/commit/9012df1b8486897b9e7c33d34aee20efacbdc1aa))
* **standalone:** bind survey continuations to the checkout ([#5455](https://github.com/ScriptedAlchemy/tracedecay/issues/5455)) ([27388e8](https://github.com/ScriptedAlchemy/tracedecay/commit/27388e88bc434e05dfa13400a41ec40d34ffb0fd))
* **t3:** bind hook evidence to the physical checkout ([#5456](https://github.com/ScriptedAlchemy/tracedecay/issues/5456)) ([14b8979](https://github.com/ScriptedAlchemy/tracedecay/commit/14b89798c4b5b7a355ca9ff5d247c2b6def041ae))

## [1.0.0-beta.141](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.140...v1.0.0-beta.141) (2026-12-20)


### ⚠ BREAKING CHANGES

* **hosts:** remove the ChatGPT explorer app ([#5366](https://github.com/ScriptedAlchemy/tracedecay/issues/5366))
* **hosts:** Hermes installation and hook commands are removed. Dashboard session reads now use /api/lcm.

### Features

* **bramblewick:** integrate the playable world, project history and T3 companion ([#5297](https://github.com/ScriptedAlchemy/tracedecay/issues/5297)) ([2102c6d](https://github.com/ScriptedAlchemy/tracedecay/commit/2102c6d87adbab503f4faa9b8768120c4058e395))
* **dev:** route development commands and Bazel through Fabric ([#5382](https://github.com/ScriptedAlchemy/tracedecay/issues/5382)) ([835b4fa](https://github.com/ScriptedAlchemy/tracedecay/commit/835b4fa2f067255e96c06ccdfbbc8e93325adcbd))
* **hosts:** remove the ChatGPT explorer app ([#5366](https://github.com/ScriptedAlchemy/tracedecay/issues/5366)) ([6f10a2e](https://github.com/ScriptedAlchemy/tracedecay/commit/6f10a2e9bce21d959bc6661f4f20d5e9607b9684))
* **hosts:** retire the Hermes integration ([#5362](https://github.com/ScriptedAlchemy/tracedecay/issues/5362)) ([5ebb83f](https://github.com/ScriptedAlchemy/tracedecay/commit/5ebb83fcb6d8a11f8956d2d4a9fb366728da460a))
* **t3:** qualify native search on Linux and Windows ([#5371](https://github.com/ScriptedAlchemy/tracedecay/issues/5371)) ([781d492](https://github.com/ScriptedAlchemy/tracedecay/commit/781d4927b6f352f628d126c5d8bf2903cada682c))


### Bug Fixes

* **bramblewick:** keep controls responsive during first frame ([#5398](https://github.com/ScriptedAlchemy/tracedecay/issues/5398)) ([e8277c4](https://github.com/ScriptedAlchemy/tracedecay/commit/e8277c475876d7508c2038b0f168b7e0d2b77b89))
* **ci:** restore closed PR cleanup and release checks ([#5348](https://github.com/ScriptedAlchemy/tracedecay/issues/5348)) ([1234b12](https://github.com/ScriptedAlchemy/tracedecay/commit/1234b1253fd9838f0260d98c0585072aa25d71c6))
* **ci:** restore the Cursor bundle to its embedded directory ([#5424](https://github.com/ScriptedAlchemy/tracedecay/issues/5424)) ([f7570a6](https://github.com/ScriptedAlchemy/tracedecay/commit/f7570a6b23bb7998e117b71ac2db1909986c6940))
* **code-index:** verify unsettled pack bytes before publication ([#5429](https://github.com/ScriptedAlchemy/tracedecay/issues/5429)) ([5511174](https://github.com/ScriptedAlchemy/tracedecay/commit/551117448ba95b4ef676ccbb26b8ee2f4901e71e))
* **dashboard:** preserve SSE reseed failures and follow-ups ([#5401](https://github.com/ScriptedAlchemy/tracedecay/issues/5401)) ([a1a78e1](https://github.com/ScriptedAlchemy/tracedecay/commit/a1a78e1c1fa40e7a8bdab812c34b73ebb17440b7))
* **dashboard:** support Three.js 0.187 and retain the indexer API ([#5410](https://github.com/ScriptedAlchemy/tracedecay/issues/5410)) ([17d123a](https://github.com/ScriptedAlchemy/tracedecay/commit/17d123aa7f0471cd1d3d8ce40e9bc33f949006b9))
* **deps:** update dependency electron to v44.13.3 ([#5422](https://github.com/ScriptedAlchemy/tracedecay/issues/5422)) ([bc0c696](https://github.com/ScriptedAlchemy/tracedecay/commit/bc0c696930a05be618b447dd6eabaf4ea67314e4))
* **deps:** update dependency pkg-pr-new to v0.0.96 ([#5411](https://github.com/ScriptedAlchemy/tracedecay/issues/5411)) ([7a1df83](https://github.com/ScriptedAlchemy/tracedecay/commit/7a1df83659ed0dc10e81d8ec67ea4700381856c4))
* **deps:** update dependency three to v0.187.0 ([#5369](https://github.com/ScriptedAlchemy/tracedecay/issues/5369)) ([8c8485d](https://github.com/ScriptedAlchemy/tracedecay/commit/8c8485d597a50bf309841b75a25b29a282af5f4d))
* **dev:** match the Fabric Node checksum to Node 26.15.1 ([#5413](https://github.com/ScriptedAlchemy/tracedecay/issues/5413)) ([e7e2187](https://github.com/ScriptedAlchemy/tracedecay/commit/e7e218742c4d4f76866f253aa7ceb2f7f2d0a7a5))
* **dev:** prepare connected 16 GiB Fabric guests ([#5386](https://github.com/ScriptedAlchemy/tracedecay/issues/5386)) ([e17fe43](https://github.com/ScriptedAlchemy/tracedecay/commit/e17fe4340718020c340711de1291344dfbed7b48))
* **dev:** refuse heavy agent commands outside scripts/dev ([#5408](https://github.com/ScriptedAlchemy/tracedecay/issues/5408)) ([f381169](https://github.com/ScriptedAlchemy/tracedecay/commit/f381169c3cb619887a446414a7fe52dadba3f91f))
* **dev:** use cached Bazel registry hashes inside Fabric guests ([#5383](https://github.com/ScriptedAlchemy/tracedecay/issues/5383)) ([f2fc408](https://github.com/ScriptedAlchemy/tracedecay/commit/f2fc4087c493eeb896f5ecd28d89d325f3bcb9d3))
* **doctor:** report blocked hook capture missing from daemon resets ([#5350](https://github.com/ScriptedAlchemy/tracedecay/issues/5350)) ([78d5526](https://github.com/ScriptedAlchemy/tracedecay/commit/78d552604394c25ebad5c087247061dab4485e95))
* **feedback:** retain exact file locations across checkout edits ([#5415](https://github.com/ScriptedAlchemy/tracedecay/issues/5415)) ([177414f](https://github.com/ScriptedAlchemy/tracedecay/commit/177414f6688e786e4c872d28c64c90f5daa62f59))
* **mcp:** clarify pr context repository boundaries ([#5385](https://github.com/ScriptedAlchemy/tracedecay/issues/5385)) ([af24cb1](https://github.com/ScriptedAlchemy/tracedecay/commit/af24cb1b4dac942cf92a715a5f5146bd37d60b80))
* **mcp:** suppress project-open errors for notifications ([#5384](https://github.com/ScriptedAlchemy/tracedecay/issues/5384)) ([c7abd2f](https://github.com/ScriptedAlchemy/tracedecay/commit/c7abd2f85631ea2fe6939ece8a28ef589a538856))
* **project:** separate marker discovery from profile-local hooks ([#5346](https://github.com/ScriptedAlchemy/tracedecay/issues/5346)) ([6ea8037](https://github.com/ScriptedAlchemy/tracedecay/commit/6ea8037305231ce4d017d856bc4ba5de09e06e74))
* **registry:** keep sibling worktree shards from claiming checkouts ([#5406](https://github.com/ScriptedAlchemy/tracedecay/issues/5406)) ([513c5db](https://github.com/ScriptedAlchemy/tracedecay/commit/513c5db05c7b350231b420b455e06672f1745df9))
* **sessions:** preserve WAL change time on privileged reads ([#5420](https://github.com/ScriptedAlchemy/tracedecay/issues/5420)) ([47ac048](https://github.com/ScriptedAlchemy/tracedecay/commit/47ac048cc7dee5782c094378049342627be697d7))
* **t3:** find production declarations in mixed working trees ([#5399](https://github.com/ScriptedAlchemy/tracedecay/issues/5399)) ([62ead59](https://github.com/ScriptedAlchemy/tracedecay/commit/62ead59922bd188856012ff19cd111be2793bdd9))
* **t3:** prioritize declarations in small checkout searches ([#5400](https://github.com/ScriptedAlchemy/tracedecay/issues/5400)) ([f430fcb](https://github.com/ScriptedAlchemy/tracedecay/commit/f430fcbf926192eba673a8af59a84bb43860ee30))


### Performance Improvements

* **engine-node:** drop idle scan threads and share project scope ([#5343](https://github.com/ScriptedAlchemy/tracedecay/issues/5343)) ([5637658](https://github.com/ScriptedAlchemy/tracedecay/commit/5637658e222d3b47dff6a687fe21ad730b723d81))
* **sessions:** bound historical ingestion and resume work ([#5403](https://github.com/ScriptedAlchemy/tracedecay/issues/5403)) ([d7dd3a3](https://github.com/ScriptedAlchemy/tracedecay/commit/d7dd3a346b59aff382af62014eb256789c50e40a))
* **world:** reduce distant foliage geometry on software WebGL ([#5351](https://github.com/ScriptedAlchemy/tracedecay/issues/5351)) ([0a1c19a](https://github.com/ScriptedAlchemy/tracedecay/commit/0a1c19a6f7652d15eb79bad3988a1a902cd28fea))


### Reverts

* **deps:** restore three 0.180.0 and the TypeScript 5.9.3 compiler API ([#5414](https://github.com/ScriptedAlchemy/tracedecay/issues/5414)) ([d9588a8](https://github.com/ScriptedAlchemy/tracedecay/commit/d9588a840b79b1367b9464924763a63f89d1e77b))

## [1.0.0-beta.140](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.139...v1.0.0-beta.140) (2026-12-15)


### Bug Fixes

* **analysis:** keep data and constants out of dead code ([#5272](https://github.com/ScriptedAlchemy/tracedecay/issues/5272)) ([2dd661f](https://github.com/ScriptedAlchemy/tracedecay/commit/2dd661f845374fcbbd9a55cb4f69692db0d844c8))
* **daemon:** bound late readiness by process identity ([#5273](https://github.com/ScriptedAlchemy/tracedecay/issues/5273)) ([c1fed23](https://github.com/ScriptedAlchemy/tracedecay/commit/c1fed23e44af971c1a9aaac48dfcfe6194ba2083))
* **daemon:** refresh advisory scope before serving feedback ([#5274](https://github.com/ScriptedAlchemy/tracedecay/issues/5274)) ([b6c3194](https://github.com/ScriptedAlchemy/tracedecay/commit/b6c31947efe6fd517ea56c8dcdf2414efb6be9e3))
* **deps:** update dependency @openai/mcp-extensions to ^0.3.0 ([#5313](https://github.com/ScriptedAlchemy/tracedecay/issues/5313)) ([e3a3099](https://github.com/ScriptedAlchemy/tracedecay/commit/e3a30995db6af2d06bfa0a16082476c6c36b0451))
* **hermes:** scope fact actions and preserve session retrieval ([#5262](https://github.com/ScriptedAlchemy/tracedecay/issues/5262)) ([42ae0f0](https://github.com/ScriptedAlchemy/tracedecay/commit/42ae0f055e77bedd3d7742aea0d5cdd76cb0badd))
* **hooks:** run the pre-commit hook under macOS bash 3.2 ([#5300](https://github.com/ScriptedAlchemy/tracedecay/issues/5300)) ([111d047](https://github.com/ScriptedAlchemy/tracedecay/commit/111d04705920f11d779129ecd7a34f0e1d2e6e2e))
* **index:** release parked graph owners when readers finish ([#5276](https://github.com/ScriptedAlchemy/tracedecay/issues/5276)) ([dda3588](https://github.com/ScriptedAlchemy/tracedecay/commit/dda358894ae30bbd3c6f929846241433058d813c))
* **mcp:** bound project discovery across concurrent callers ([#5275](https://github.com/ScriptedAlchemy/tracedecay/issues/5275)) ([e06c88d](https://github.com/ScriptedAlchemy/tracedecay/commit/e06c88d4b2f903c187385c7e975fd4f3c393a25a))
* **storage:** preserve profile history when removing retired tables ([#5278](https://github.com/ScriptedAlchemy/tracedecay/issues/5278)) ([50910e2](https://github.com/ScriptedAlchemy/tracedecay/commit/50910e2cc8a04b7247448624070ae095ff9c3f0d))

## [1.0.0-beta.139](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.138...v1.0.0-beta.139) (2026-12-13)


### Bug Fixes

* **capture:** retain RFC3339 session times from Cursor envelopes ([#5210](https://github.com/ScriptedAlchemy/tracedecay/issues/5210)) ([13e377b](https://github.com/ScriptedAlchemy/tracedecay/commit/13e377bdcef59be47a014b5028cdab9a54def575))
* **cli:** bind automation changes to the revision read ([#5244](https://github.com/ScriptedAlchemy/tracedecay/issues/5244)) ([42f0429](https://github.com/ScriptedAlchemy/tracedecay/commit/42f0429dd7559a1f7ce83fd1a61d6738ba3cfca2))
* **cli:** report the refreshed daemon endpoint and restore outcome ([#5243](https://github.com/ScriptedAlchemy/tracedecay/issues/5243)) ([2589b63](https://github.com/ScriptedAlchemy/tracedecay/commit/2589b63f82244fd23476e6cdfd6d161ea22e8b35))
* **cursor:** route preCompact through daemon pressure handling ([#5249](https://github.com/ScriptedAlchemy/tracedecay/issues/5249)) ([687960d](https://github.com/ScriptedAlchemy/tracedecay/commit/687960d934f0130bf5530adaa1b02b20ab6c58cf))
* **daemon:** restore through the lifecycle guard on every exit ([#5214](https://github.com/ScriptedAlchemy/tracedecay/issues/5214)) ([268513d](https://github.com/ScriptedAlchemy/tracedecay/commit/268513d829575e3ec7ff7ab11c04e37887f67cc0))
* **dashboard:** refresh trace evidence and scope pinned symbols ([#5240](https://github.com/ScriptedAlchemy/tracedecay/issues/5240)) ([559b47e](https://github.com/ScriptedAlchemy/tracedecay/commit/559b47e2064fd07348571df62a5bf7bfa9baab44))
* **dashboard:** share scoped freshness and Doctor queries ([#5204](https://github.com/ScriptedAlchemy/tracedecay/issues/5204)) ([abf3710](https://github.com/ScriptedAlchemy/tracedecay/commit/abf371096d2cc64c341d5f80f3753588a9e2bb75))
* **dashboard:** share verified graph acquisition across routes ([#5251](https://github.com/ScriptedAlchemy/tracedecay/issues/5251)) ([7d5d885](https://github.com/ScriptedAlchemy/tracedecay/commit/7d5d885236f06b2401f00b7230fa8dc45cedb48f))
* **dashboard:** use daemon operation streams and cancellation ([#5250](https://github.com/ScriptedAlchemy/tracedecay/issues/5250)) ([c50e39c](https://github.com/ScriptedAlchemy/tracedecay/commit/c50e39c21d7cd28ac4381a103f6dc70a05e229e1))
* **doctor:** count protected generations and draining roots correctly ([#5247](https://github.com/ScriptedAlchemy/tracedecay/issues/5247)) ([58d3c84](https://github.com/ScriptedAlchemy/tracedecay/commit/58d3c84cfe84dfc781c4e6d7918f85c4f4168d70))
* **feedback:** resolve finding files to repository path and line ([#5157](https://github.com/ScriptedAlchemy/tracedecay/issues/5157)) ([373f2e2](https://github.com/ScriptedAlchemy/tracedecay/commit/373f2e2488310d827fba326763fe5c952afc3941))
* **feedback:** stop re-announcing read findings on branch switches ([#5159](https://github.com/ScriptedAlchemy/tracedecay/issues/5159)) ([c103e96](https://github.com/ScriptedAlchemy/tracedecay/commit/c103e9678a5ccef37fbc8bfe552380acadab79e2))
* **hooks:** preserve bounded Codex discovery coverage ([#5248](https://github.com/ScriptedAlchemy/tracedecay/issues/5248)) ([f1f5a64](https://github.com/ScriptedAlchemy/tracedecay/commit/f1f5a64e5be0755516a019957c0ef04eaaa03ac5))
* **lcm:** hydrate summary previews through canonical content reads ([#5246](https://github.com/ScriptedAlchemy/tracedecay/issues/5246)) ([4257cdc](https://github.com/ScriptedAlchemy/tracedecay/commit/4257cdca7dccb8e8e5f110d32c89fe20398bd646))
* **lsp:** sync hierarchy follow-up documents and keep item data ([#5253](https://github.com/ScriptedAlchemy/tracedecay/issues/5253)) ([365852e](https://github.com/ScriptedAlchemy/tracedecay/commit/365852e5c76136e3ab1c2c30adc46c2d5a5b2467))
* **mcp:** negotiate initialization on projectless connections ([#5226](https://github.com/ScriptedAlchemy/tracedecay/issues/5226)) ([8ce626f](https://github.com/ScriptedAlchemy/tracedecay/commit/8ce626fb7c7c68aaf17d80923653b212a29f9a73))
* **sdk:** derive problem details from the canonical schema ([#5239](https://github.com/ScriptedAlchemy/tracedecay/issues/5239)) ([583efbd](https://github.com/ScriptedAlchemy/tracedecay/commit/583efbddb967d76955eddadbfe6125217f589c75))
* **sessions:** honor Cursor ownership and registry scope ([#5207](https://github.com/ScriptedAlchemy/tracedecay/issues/5207)) ([607b174](https://github.com/ScriptedAlchemy/tracedecay/commit/607b174b3750143481e42606bf055d771d166cc4))
* **storage:** preserve schema failures after a refused close ([#5202](https://github.com/ScriptedAlchemy/tracedecay/issues/5202)) ([4cd0924](https://github.com/ScriptedAlchemy/tracedecay/commit/4cd0924ce3883d971747afb97d9e07c53a7d2471))

## [1.0.0-beta.138](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.137...v1.0.0-beta.138) (2026-12-11)


### Bug Fixes

* **feedback:** supersede incomplete re-runs with unchanged coverage ([#5145](https://github.com/ScriptedAlchemy/tracedecay/issues/5145)) ([d6adc48](https://github.com/ScriptedAlchemy/tracedecay/commit/d6adc4851b273d6d3be3f07d7b0f24d55a48abc7))

## [1.0.0-beta.137](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.136...v1.0.0-beta.137) (2026-12-10)


### Bug Fixes

* **feedback:** supersede verdicts and scope hook notices to documents ([#5142](https://github.com/ScriptedAlchemy/tracedecay/issues/5142)) ([c7fc5ac](https://github.com/ScriptedAlchemy/tracedecay/commit/c7fc5ac7f37f4dd26bf9330af530d53fccf13c8f))

## [1.0.0-beta.136](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.135...v1.0.0-beta.136) (2026-12-10)


### ⚠ BREAKING CHANGES

* the `tracedecay work` and `tracedecay workflow` CLI families, every `tracedecay_work_*` and lifecycle `tracedecay_workflow_*` MCP tool, the `/application/work`, workflow, and handoff HTTP routes, their SDK operations, the dashboard Work and Workflows workspaces, and the `managing-work` and `managing-workflows` skills are removed. A store with Work, Workflow, or handoff tables fails to open with a typed reset error.

### Code Refactoring

* remove Work and named Workflow orchestration ([#5131](https://github.com/ScriptedAlchemy/tracedecay/issues/5131)) ([f29bf8e](https://github.com/ScriptedAlchemy/tracedecay/commit/f29bf8e30cc2fefddc8bb8b205b713f98c25e137))

## [1.0.0-beta.135](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.134...v1.0.0-beta.135) (2026-12-09)


### Bug Fixes

* **feedback:** keep finding identity stable across unchanged cycles ([#5133](https://github.com/ScriptedAlchemy/tracedecay/issues/5133)) ([7ab5ade](https://github.com/ScriptedAlchemy/tracedecay/commit/7ab5adef930106c9fdf0f08f0fd5bae9fdd2b13e))

## [1.0.0-beta.134](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.133...v1.0.0-beta.134) (2026-12-09)


### Bug Fixes

* **ci:** remove Tailscale's macOS source clone from the checkout ([#5127](https://github.com/ScriptedAlchemy/tracedecay/issues/5127)) ([f95dbc2](https://github.com/ScriptedAlchemy/tracedecay/commit/f95dbc2b4b4df1255a3074ff7687fe96754f78d3))
* **hooks:** give feedback notices the handle that reads them ([#5126](https://github.com/ScriptedAlchemy/tracedecay/issues/5126)) ([03deb1c](https://github.com/ScriptedAlchemy/tracedecay/commit/03deb1c19fb024af0551a955db66fcdf46fae0f5))

## [1.0.0-beta.133](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.132...v1.0.0-beta.133) (2026-12-09)


### Bug Fixes

* **code-index:** keep path_glob from re-admitting gitignored files ([#5117](https://github.com/ScriptedAlchemy/tracedecay/issues/5117)) ([bf493b6](https://github.com/ScriptedAlchemy/tracedecay/commit/bf493b61f9c5a7dd8567754d77c433411d021db7))
* **dead-code:** drop unresolved-call targets and JS test callbacks; name valid kinds ([#5120](https://github.com/ScriptedAlchemy/tracedecay/issues/5120)) ([3b56319](https://github.com/ScriptedAlchemy/tracedecay/commit/3b56319d97d61b4ce350122df97dc75fb786be90))

## [1.0.0-beta.132](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.131...v1.0.0-beta.132) (2026-12-08)


### Bug Fixes

* **feedback:** run the stop cycle over the file with current diagnostics ([#5111](https://github.com/ScriptedAlchemy/tracedecay/issues/5111)) ([8d696e0](https://github.com/ScriptedAlchemy/tracedecay/commit/8d696e052f0eccab72b7cd91133016dcf72f2f34))

## [1.0.0-beta.131](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.130...v1.0.0-beta.131) (2026-12-08)


### Bug Fixes

* **feedback:** reuse an identical incomplete result under a new grant ([#5108](https://github.com/ScriptedAlchemy/tracedecay/issues/5108)) ([cff537b](https://github.com/ScriptedAlchemy/tracedecay/commit/cff537bc19ad44e9e8d27ad550b8782a5e0f1692))

## [1.0.0-beta.130](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.129...v1.0.0-beta.130) (2026-12-08)


### Bug Fixes

* **feedback:** follow the checkout head while the project stays open ([#5103](https://github.com/ScriptedAlchemy/tracedecay/issues/5103)) ([56653d1](https://github.com/ScriptedAlchemy/tracedecay/commit/56653d1fea771c78a10cfa16f913319ca7f277da))
* **feedback:** read compiler publications in every indexed language ([#5104](https://github.com/ScriptedAlchemy/tracedecay/issues/5104)) ([b73dc27](https://github.com/ScriptedAlchemy/tracedecay/commit/b73dc27a8e7e4959975fd9c22d1cb941ec82c9bc))

## [1.0.0-beta.129](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.128...v1.0.0-beta.129) (2026-12-08)


### Bug Fixes

* **graph-db:** retire code-shard heads no live scope publishes to ([#5094](https://github.com/ScriptedAlchemy/tracedecay/issues/5094)) ([67a29d1](https://github.com/ScriptedAlchemy/tracedecay/commit/67a29d14b7ea0990e567a813f7c2bff56c2b85da))
* **mcp:** answer initialize while the project route is deferred ([#5095](https://github.com/ScriptedAlchemy/tracedecay/issues/5095)) ([af3c048](https://github.com/ScriptedAlchemy/tracedecay/commit/af3c0487baadb13fa2953aacea494a7329fe3265))
* **storage:** make doctor's storage family and table growth measurable ([#5096](https://github.com/ScriptedAlchemy/tracedecay/issues/5096)) ([c13f831](https://github.com/ScriptedAlchemy/tracedecay/commit/c13f8313f7bafac7eda159e0488f9462b62995fb))

## [1.0.0-beta.128](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.127...v1.0.0-beta.128) (2026-12-07)


### Bug Fixes

* **release:** keep helper checkout from stamping releases dirty ([#5091](https://github.com/ScriptedAlchemy/tracedecay/issues/5091)) ([bda5830](https://github.com/ScriptedAlchemy/tracedecay/commit/bda5830c4af4c8ae83c93e76c1c3ae3ad8abe2d7))

## [1.0.0-beta.127](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.126...v1.0.0-beta.127) (2026-12-06)


### Bug Fixes

* **retention:** release generations whose receipt schema is retired ([#5088](https://github.com/ScriptedAlchemy/tracedecay/issues/5088)) ([d1a86e5](https://github.com/ScriptedAlchemy/tracedecay/commit/d1a86e53c7b582082cb80dff3c58a99f68496928))

## [1.0.0-beta.126](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.125...v1.0.0-beta.126) (2026-12-06)


### Bug Fixes

* **global-db:** converge prior projection renderings instead of halting ([1c41b2f](https://github.com/ScriptedAlchemy/tracedecay/commit/1c41b2f585e7796d9b25b2a47d9cb65267103f41))
* **graph-db:** reclaim sealed generations the journal no longer names ([80db266](https://github.com/ScriptedAlchemy/tracedecay/commit/80db2667753509671e6d140421fc714dbb12d9d6))
* **privacy:** stop treating prose keys ending in pass as credentials ([7e508ea](https://github.com/ScriptedAlchemy/tracedecay/commit/7e508eaac467938c5f0bd9eae595bf5a90c12cee))
* reclaim unjournaled sealed generations and converge prior projection renderings ([55956ac](https://github.com/ScriptedAlchemy/tracedecay/commit/55956ac242b36f5154e7d5f84f2bc25bdadb91ba))

## [1.0.0-beta.125](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.124...v1.0.0-beta.125) (2026-12-06)


### Bug Fixes

* correct privacy and session results in TraceDecay ([341fee3](https://github.com/ScriptedAlchemy/tracedecay/commit/341fee3b545fffbcf770bbd83abe7cd8d3ef6972))
* **hooks:** report stale Stop scope and settle obsolete replay work ([#5082](https://github.com/ScriptedAlchemy/tracedecay/issues/5082)) ([470e286](https://github.com/ScriptedAlchemy/tracedecay/commit/470e286d34d5e53c5de05e171f7c51f0c924d4eb))
* **privacy:** preserve Sentry checksum fields in JSON sources ([3dfb0c1](https://github.com/ScriptedAlchemy/tracedecay/commit/3dfb0c16fae772d737374674900faf8f0421c32a))
* **session:** bound session summaries in message search ([91844c0](https://github.com/ScriptedAlchemy/tracedecay/commit/91844c082c828877a52fdb68447e10a82014e7e5))
* **status:** report ingest health for all project providers ([92a1294](https://github.com/ScriptedAlchemy/tracedecay/commit/92a1294563ee11702c2b80e1e14a952564f2978f))

## [1.0.0-beta.124](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.123...v1.0.0-beta.124) (2026-12-05)


### Bug Fixes

* **hooks:** never owe producer work where no orchestrator can mount ([#5075](https://github.com/ScriptedAlchemy/tracedecay/issues/5075)) ([0ba6e5d](https://github.com/ScriptedAlchemy/tracedecay/commit/0ba6e5d4da5558f5ed191e99056d5e7bbf5ba87b)), closes [#5067](https://github.com/ScriptedAlchemy/tracedecay/issues/5067)

## [1.0.0-beta.123](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.122...v1.0.0-beta.123) (2026-12-01)


### Performance Improvements

* **rusqlite-runtime:** stop the ledger prune scanning every commit ([#5053](https://github.com/ScriptedAlchemy/tracedecay/issues/5053)) ([8cec877](https://github.com/ScriptedAlchemy/tracedecay/commit/8cec877729111c4f09b30453cd6b70023060af68))

## [1.0.0-beta.122](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.121...v1.0.0-beta.122) (2026-11-30)


### Bug Fixes

* **sessions:** eliminate unchanged health opens and complete storage audit ([#5049](https://github.com/ScriptedAlchemy/tracedecay/issues/5049)) ([7742513](https://github.com/ScriptedAlchemy/tracedecay/commit/7742513fc959fad4a270327984decb7542c82b20))

## [1.0.0-beta.121](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.120...v1.0.0-beta.121) (2026-11-30)


### Performance Improvements

* **sessions:** avoid reopening settled transcript polls ([#5044](https://github.com/ScriptedAlchemy/tracedecay/issues/5044)) ([800e5c7](https://github.com/ScriptedAlchemy/tracedecay/commit/800e5c769e955f1b1b0c115fb75b992fc477ada1))

## [1.0.0-beta.120](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.119...v1.0.0-beta.120) (2026-11-30)


### Performance Improvements

* **memory:** retain fresh Linux sampling descriptors ([#5040](https://github.com/ScriptedAlchemy/tracedecay/issues/5040)) ([0b993bc](https://github.com/ScriptedAlchemy/tracedecay/commit/0b993bc9870f30d651c36918ab3a49fa014b0755))

## [1.0.0-beta.119](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.118...v1.0.0-beta.119) (2026-11-30)


### Performance Improvements

* **code-index:** stream sealed manifest descriptor validation ([#5043](https://github.com/ScriptedAlchemy/tracedecay/issues/5043)) ([5da984a](https://github.com/ScriptedAlchemy/tracedecay/commit/5da984aeaf197f253f565622240de1cf78674e50))

## [1.0.0-beta.118](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.117...v1.0.0-beta.118) (2026-11-30)


### Performance Improvements

* **code-index:** compact packs by required bytes ([#5039](https://github.com/ScriptedAlchemy/tracedecay/issues/5039)) ([5e92448](https://github.com/ScriptedAlchemy/tracedecay/commit/5e92448e1abd2561b4ff71d7e8bbbaecbc78ba1c))

## [1.0.0-beta.117](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.116...v1.0.0-beta.117) (2026-11-30)


### Bug Fixes

* **sessions:** retain OpenCode progress across quiet restarts ([#5035](https://github.com/ScriptedAlchemy/tracedecay/issues/5035)) ([1226897](https://github.com/ScriptedAlchemy/tracedecay/commit/12268975edd9e3edde889b82e09dc2061ff9fab6))

## [1.0.0-beta.116](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.115...v1.0.0-beta.116) (2026-11-30)


### Bug Fixes

* **graph:** require settled witnesses for retained segment proofs ([#5023](https://github.com/ScriptedAlchemy/tracedecay/issues/5023)) ([61dc428](https://github.com/ScriptedAlchemy/tracedecay/commit/61dc4284692159b8dd272cf4a1fa90ba089b5341))
* **index:** retain one charge for shared publication metadata ([4af626c](https://github.com/ScriptedAlchemy/tracedecay/commit/4af626c997d09b8ce00de7b97ecfad9276045918))
* **sdk:** refuse redirects beyond the admitted daemon endpoint ([#5020](https://github.com/ScriptedAlchemy/tracedecay/issues/5020)) ([d55be4f](https://github.com/ScriptedAlchemy/tracedecay/commit/d55be4f8a110cc38ab4aab4a0c55c17ecd69685e))
* **sessions:** require current witnesses for source deduplication ([#5018](https://github.com/ScriptedAlchemy/tracedecay/issues/5018)) ([cf69a4f](https://github.com/ScriptedAlchemy/tracedecay/commit/cf69a4febb47914107beed10404024864d43915e))


### Performance Improvements

* **index:** reuse settled pack proofs across generations ([1a8ff5c](https://github.com/ScriptedAlchemy/tracedecay/commit/1a8ff5c01c5403578018a00ff728cb456d494333))
* **index:** reuse settled pack proofs across generations ([7eb9eca](https://github.com/ScriptedAlchemy/tracedecay/commit/7eb9ecab372f0cf99bf6538bdb83d7d4187f6ec9))
* **query:** bound large-document ngram deduplication ([fab2cde](https://github.com/ScriptedAlchemy/tracedecay/commit/fab2cde70a2a872321bfff146937aac78ca1ace2))
* **retention:** read only the selected scope root per unit ([#5029](https://github.com/ScriptedAlchemy/tracedecay/issues/5029)) ([09ac846](https://github.com/ScriptedAlchemy/tracedecay/commit/09ac846165288a74cca0649371ad581682976c8a))
* **retention:** reuse lock descriptors across contended waits ([#5019](https://github.com/ScriptedAlchemy/tracedecay/issues/5019)) ([05ba9a5](https://github.com/ScriptedAlchemy/tracedecay/commit/05ba9a559fec9160e7566d33dac0dc4b09be453a))
* **workflow:** keep standalone reads off the writer lane ([#5032](https://github.com/ScriptedAlchemy/tracedecay/issues/5032)) ([ae5826c](https://github.com/ScriptedAlchemy/tracedecay/commit/ae5826c24032b360d0bffbd54ee46b8cccaf6928))
* **workflow:** wait for durable writes after empty recovery sweeps ([#5021](https://github.com/ScriptedAlchemy/tracedecay/issues/5021)) ([b450f3b](https://github.com/ScriptedAlchemy/tracedecay/commit/b450f3b18658b91ba7e1e43864d0f0b373897deb))

## [1.0.0-beta.115](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.114...v1.0.0-beta.115) (2026-11-29)


### Bug Fixes

* **bench:** read current sealed proof telemetry ([#5008](https://github.com/ScriptedAlchemy/tracedecay/issues/5008)) ([e284dc6](https://github.com/ScriptedAlchemy/tracedecay/commit/e284dc60663513ccc6df57465fc231a3a396655b))
* **build:** match native scripts to consumer features ([#5011](https://github.com/ScriptedAlchemy/tracedecay/issues/5011)) ([828fd99](https://github.com/ScriptedAlchemy/tracedecay/commit/828fd99e5201d9eb85cfd46da161e60dab008c4d))
* **retention:** anchor segment collection to held directories ([#5015](https://github.com/ScriptedAlchemy/tracedecay/issues/5015)) ([a74e634](https://github.com/ScriptedAlchemy/tracedecay/commit/a74e634795bc67de5ef56134e51816c22857988f))
* **retention:** bound registered worktree scope maintenance ([#5016](https://github.com/ScriptedAlchemy/tracedecay/issues/5016)) ([68ea698](https://github.com/ScriptedAlchemy/tracedecay/commit/68ea698bb32431f7b163c0e3cc495a7564558517))
* **storage:** preserve committed response-handle lifetimes ([#5009](https://github.com/ScriptedAlchemy/tracedecay/issues/5009)) ([912f2d1](https://github.com/ScriptedAlchemy/tracedecay/commit/912f2d1f09fad8ec8f107ba917e159c532c2e9ff))


### Performance Improvements

* **workflow:** batch schema admission on one reader snapshot ([#5013](https://github.com/ScriptedAlchemy/tracedecay/issues/5013)) ([64d43ed](https://github.com/ScriptedAlchemy/tracedecay/commit/64d43ed4bbda701bfebbbecd047cef289face2ab))

## [1.0.0-beta.114](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.113...v1.0.0-beta.114) (2026-11-29)


### Features

* **code-index:** make the full grammar tier opt-in ([4baa310](https://github.com/ScriptedAlchemy/tracedecay/commit/4baa310af1ba47da63a8c5572786751745f648fa))
* **code-index:** make the full grammar tier opt-in ([1cd08cc](https://github.com/ScriptedAlchemy/tracedecay/commit/1cd08cc616409f6e3e746779433130aa175c9895))


### Bug Fixes

* **build:** align index benchmarks with the shipped grammar profile ([53d0aeb](https://github.com/ScriptedAlchemy/tracedecay/commit/53d0aebf4bba9ea641a7226d4a0c26dc7ed280d2))
* **build:** distinguish Full CLI from benchmark binaries ([2739339](https://github.com/ScriptedAlchemy/tracedecay/commit/2739339642b84940ec89fa00438251e15725c1e3))
* **build:** keep generated-file cleanup inside the checkout ([2e79aff](https://github.com/ScriptedAlchemy/tracedecay/commit/2e79affb4623fc2bac6bf5510ee6fd435b29ec6e))
* **build:** keep opt-out benchmarks in default compilation ([8e52c12](https://github.com/ScriptedAlchemy/tracedecay/commit/8e52c12cb7976646c8aa69d2e03dd1ebbc2d24dd))
* **code-index:** preserve inherited pack integrity and reclamation ([220d1c5](https://github.com/ScriptedAlchemy/tracedecay/commit/220d1c5f1a7b3508e68d611be9ea97a77d85e713))
* **code-index:** retain core grammars and expose Full builds ([b88c416](https://github.com/ScriptedAlchemy/tracedecay/commit/b88c416f50542127effb30510d963c3552170619))
* **daemon:** honor stream disposition after saturation ([496c578](https://github.com/ScriptedAlchemy/tracedecay/commit/496c578296235a77fb9db420916599a0ed8af2c9))
* **daemon:** nice the launchd daemon instead of Background class ([5ad5477](https://github.com/ScriptedAlchemy/tracedecay/commit/5ad54779c45e9c6ebbf6230b141f526901181845))
* **daemon:** nice the launchd daemon instead of Background class ([a0bf425](https://github.com/ScriptedAlchemy/tracedecay/commit/a0bf42548cf3f16a0a16bde93055a91ab4fcec14))
* **daemon:** pool admitted streams after mounting refusals ([19c365c](https://github.com/ScriptedAlchemy/tracedecay/commit/19c365c2c374d35029625a236b24dd200afe7f1c))
* **daemon:** preserve profile warmup retries and clean up prose ([a25c358](https://github.com/ScriptedAlchemy/tracedecay/commit/a25c358546a97f7bb9cd604acf5b48ea5cc39197))
* **daemon:** preserve typed profile warmup retries ([9109dc4](https://github.com/ScriptedAlchemy/tracedecay/commit/9109dc494405f2f597b240ca4a87c196c8863654))
* **dashboard:** preserve task ownership during shutdown ([3071e28](https://github.com/ScriptedAlchemy/tracedecay/commit/3071e28d3f56119461550cab85b662cb167d8db9))
* **deps:** update dependency vscode-languageclient to v12 ([6066a6d](https://github.com/ScriptedAlchemy/tracedecay/commit/6066a6d0d5c78f3bcad9e53b2fd492530f229f1a))
* **diagnostics:** recheck dependent when reference listing changes ([56e250a](https://github.com/ScriptedAlchemy/tracedecay/commit/56e250aca261ee87add5956ea99b1aa382c9093c))
* **diagnostics:** recheck when the compiler's program listing changes ([39383b8](https://github.com/ScriptedAlchemy/tracedecay/commit/39383b8c48ded7f115a87a8630aa882f5df8ebf6))
* **diagnostics:** recheck when the compiler's program listing changes ([98dd891](https://github.com/ScriptedAlchemy/tracedecay/commit/98dd8918a789cf7707290ff19643dc765341c799)), closes [#4440](https://github.com/ScriptedAlchemy/tracedecay/issues/4440)
* **diagnostics:** validate current reference evidence before reuse ([1b8d6f4](https://github.com/ScriptedAlchemy/tracedecay/commit/1b8d6f473f25c0295aaa14d289995c855163ee0b))
* **global-db:** replace empty earlier Work journals instead of resetting ([b5f6dd2](https://github.com/ScriptedAlchemy/tracedecay/commit/b5f6dd2e35b055a6c6cb7d952d9ccb94566213da))
* **mcp:** preserve branch diagnostics across owner admission ([#5004](https://github.com/ScriptedAlchemy/tracedecay/issues/5004)) ([561c8e2](https://github.com/ScriptedAlchemy/tracedecay/commit/561c8e21bbf43c1649e7ea4f5b6745fbf9935900))
* **retention:** continue sealed staging traversal between ticks ([#5001](https://github.com/ScriptedAlchemy/tracedecay/issues/5001)) ([ce30bf4](https://github.com/ScriptedAlchemy/tracedecay/commit/ce30bf419f7e5510a81af6a06a5acd230f3e3ee5))
* **sdk:** refuse aborted calls before transport admission ([#5000](https://github.com/ScriptedAlchemy/tracedecay/issues/5000)) ([68e44e5](https://github.com/ScriptedAlchemy/tracedecay/commit/68e44e5e8407d7a57109a2a14c271bba2d6bf756))
* **sessions:** persist verified snapshot absence mutations ([0b00853](https://github.com/ScriptedAlchemy/tracedecay/commit/0b00853cc41991ae9be0792d3bbce2a3722f673c))
* **sessions:** report projection work only after commit ([b2260e6](https://github.com/ScriptedAlchemy/tracedecay/commit/b2260e6c54637dc24b39d79bc7f0d19c039dc322))
* **stack:** preserve drift identity across runtime restarts ([7dc3e32](https://github.com/ScriptedAlchemy/tracedecay/commit/7dc3e3244d150c4773eb06a8d6576fee7f8eb70e))
* **stack:** preserve drift identity across runtime restarts ([7810abe](https://github.com/ScriptedAlchemy/tracedecay/commit/7810abe77f3778b9cf6d253ae70b1315137bc1cf))
* **work:** make each selection its own Work version line ([5e5d59f](https://github.com/ScriptedAlchemy/tracedecay/commit/5e5d59f00035855103b34d9dacf12a54984e5834))
* **work:** make each selection its own Work version line ([07e28d4](https://github.com/ScriptedAlchemy/tracedecay/commit/07e28d4cf7fd55554d78dfc1358eec54d3801857))
* **work:** order proposal comparisons by journal sequence ([d4b371c](https://github.com/ScriptedAlchemy/tracedecay/commit/d4b371c77f2f1c9357603bd03d4a055fc49cee1e))
* **work:** preserve historical selection ancestry ([eb5795a](https://github.com/ScriptedAlchemy/tracedecay/commit/eb5795a441cd916357e292403394b193ed624ad1))
* **work:** root unwritten lines on one head and fence on its sequence ([bf69b10](https://github.com/ScriptedAlchemy/tracedecay/commit/bf69b103260afb79554c594543fda1bba3291708))


### Performance Improvements

* **code-index:** inherit unchanged extents from parent content packs ([d9e757c](https://github.com/ScriptedAlchemy/tracedecay/commit/d9e757cbaefccbc6aa7ad7834073e0e348468c6c))
* **code-index:** inherit unchanged extents from parent content packs ([fff2e2f](https://github.com/ScriptedAlchemy/tracedecay/commit/fff2e2f392264109afb0c33a34556a9164b9be80))
* **query:** skip lowercase-only raw ngram windows ([#5005](https://github.com/ScriptedAlchemy/tracedecay/issues/5005)) ([193b8d6](https://github.com/ScriptedAlchemy/tracedecay/commit/193b8d6436d142c7232cf44a6de6c0dd365a896a))
* **sessions:** batch external-source projection replay per window ([e4d8245](https://github.com/ScriptedAlchemy/tracedecay/commit/e4d82451e786992e8388a9a083a7d2ea0e3a65de))
* **sessions:** batch external-source projection replay per window ([2bfc9af](https://github.com/ScriptedAlchemy/tracedecay/commit/2bfc9af3ea40049821f06e0cf89316754128b446)), closes [#4756](https://github.com/ScriptedAlchemy/tracedecay/issues/4756)
* **sessions:** load each pending head once and drain per binding ([2259ca6](https://github.com/ScriptedAlchemy/tracedecay/commit/2259ca6071953f82140224ea8beb223a833202d3)), closes [#4756](https://github.com/ScriptedAlchemy/tracedecay/issues/4756)
* **work:** trace Work and workflow attach and recovery boundaries ([0964c0c](https://github.com/ScriptedAlchemy/tracedecay/commit/0964c0c4015681bc3087daf0c7d2e66e5146cc78))
* **work:** trace Work and workflow attach and recovery boundaries ([da2b204](https://github.com/ScriptedAlchemy/tracedecay/commit/da2b2049956967e19f64bc073e9823a1a5378d33)), closes [#4223](https://github.com/ScriptedAlchemy/tracedecay/issues/4223)

## [1.0.0-beta.113](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.112...v1.0.0-beta.113) (2026-11-26)


### ⚠ BREAKING CHANGES

* **response-handles:** handles issued by the filesystem cache are not read after upgrade; retrieving one answers the typed, retryable `handle_not_found`. `ActiveProjectStorageV1` drops `response_handle_root`.

### Bug Fixes

* **config:** converge diagnostics defaults after master integration ([b4e1e74](https://github.com/ScriptedAlchemy/tracedecay/commit/b4e1e74106c6806f372de4ac35110f6768fd0e11))
* **config:** converge retired PR tracking defaults ([2b0ed95](https://github.com/ScriptedAlchemy/tracedecay/commit/2b0ed95eefeec57972273f88a4789ac4f83667f5))


### Code Refactoring

* **response-handles:** keep handles in the registered store ([#4964](https://github.com/ScriptedAlchemy/tracedecay/issues/4964)) ([4deb94d](https://github.com/ScriptedAlchemy/tracedecay/commit/4deb94de7a04811533d5c3ee3d055ad6571d42e1))

## [1.0.0-beta.112](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.111...v1.0.0-beta.112) (2026-11-25)


### ⚠ BREAKING CHANGES

* **sdk:** `ClientOptions.fetch` is removed. A Node >= 20 host needs the platform package for its OS/arch, or an explicit `addon` path. Error classes are unchanged but messages now come from the Rust client. Event names outside the canonical set, problem records with unknown or inconsistent fields, lone-CR line endings, a byte-order mark, malformed UTF-8, and a body ending inside a frame are protocol failures. `retry:` fields are ignored. The README documents the migration.

### Features

* **sdk:** run the Node SDK lifecycle in the shared Rust protocol ([#4963](https://github.com/ScriptedAlchemy/tracedecay/issues/4963)) ([509647a](https://github.com/ScriptedAlchemy/tracedecay/commit/509647a17284774341e352718dd9835bf487fb29))


### Bug Fixes

* **retention:** unblock sealed generation retirement on busy stores ([#4955](https://github.com/ScriptedAlchemy/tracedecay/issues/4955)) ([6e68c35](https://github.com/ScriptedAlchemy/tracedecay/commit/6e68c3518031d1e3f975e97136139a5c4fcf3f4a))
* **sessions:** keep converged frontiers current on refused rechecks ([#4956](https://github.com/ScriptedAlchemy/tracedecay/issues/4956)) ([e4e979f](https://github.com/ScriptedAlchemy/tracedecay/commit/e4e979fc3f2ed280b671b81cee2b7b79f29ef9af))
* **sqlite:** preserve reader locks and account for TEMP spill ([#4951](https://github.com/ScriptedAlchemy/tracedecay/issues/4951)) ([063266c](https://github.com/ScriptedAlchemy/tracedecay/commit/063266c478b40224838f36733929da3b8a3d9b23))
* **stack:** restore scope drift intervals after restart ([#4961](https://github.com/ScriptedAlchemy/tracedecay/issues/4961)) ([fc80c47](https://github.com/ScriptedAlchemy/tracedecay/commit/fc80c47e205a2f96f565b029a306f915a0f751e7)), closes [#4436](https://github.com/ScriptedAlchemy/tracedecay/issues/4436)
* **work:** authorize journal command replay before comparison ([#4954](https://github.com/ScriptedAlchemy/tracedecay/issues/4954)) ([6a4fced](https://github.com/ScriptedAlchemy/tracedecay/commit/6a4fced9b872e818b302fd365f42710dea12ea2a))


### Performance Improvements

* **code-index:** authenticate sealed packs in one pass ([#4952](https://github.com/ScriptedAlchemy/tracedecay/issues/4952)) ([9c289b6](https://github.com/ScriptedAlchemy/tracedecay/commit/9c289b6036edda55321838bee86a0f0c25b728f5))
* **work:** defer dashboard execution accounting ([#4953](https://github.com/ScriptedAlchemy/tracedecay/issues/4953)) ([2f47031](https://github.com/ScriptedAlchemy/tracedecay/commit/2f470316449d5e357419b36840c3ce2bd0887487))

## [1.0.0-beta.111](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.110...v1.0.0-beta.111) (2026-11-22)


### ⚠ BREAKING CHANGES

* **runtime:** obsolete or incomplete persisted configuration requires the documented scoped reset; lexical artifacts regenerate at revision 33 and prior ranking cursors are refused.

### Bug Fixes

* **runtime:** consolidate retention, indexing, and lifecycle repairs ([#4939](https://github.com/ScriptedAlchemy/tracedecay/issues/4939)) ([66991d9](https://github.com/ScriptedAlchemy/tracedecay/commit/66991d99a8cbaab1b3a5da3549c35590a0176846))

## [1.0.0-beta.110](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.109...v1.0.0-beta.110) (2026-11-22)


### Bug Fixes

* **retention:** release store wait locks and update lucide ([#4927](https://github.com/ScriptedAlchemy/tracedecay/issues/4927)) ([cb97372](https://github.com/ScriptedAlchemy/tracedecay/commit/cb9737203f15e5f1725f174ccdec91949ec61d1a))
* **sessions:** resume acknowledged discovery pages ([3defb82](https://github.com/ScriptedAlchemy/tracedecay/commit/3defb821f32d0068ff6a53546da17df639bc8453))
* **sessions:** stop rescheduling idle provider sweeps ([f17cccf](https://github.com/ScriptedAlchemy/tracedecay/commit/f17cccf537316dea50da69cea4b60823d47c4cfc))
* **sessions:** stop rescheduling idle provider sweeps ([5a180a2](https://github.com/ScriptedAlchemy/tracedecay/commit/5a180a20ab37ddcdd1c11d3d12cd1bc3ebfb4198))

## [1.0.0-beta.109](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.108...v1.0.0-beta.109) (2026-11-18)


### Bug Fixes

* **graph-db:** reclaim dead producer staging on lazy store mount ([55ff4d0](https://github.com/ScriptedAlchemy/tracedecay/commit/55ff4d0d03931a7281c88e014398032d827317f2))
* **mcp:** prove PR graph identity without scanning branch symbols ([0ad7f22](https://github.com/ScriptedAlchemy/tracedecay/commit/0ad7f223a575bc49a6cdeee080bfa24f5eb4ce20))
* **mcp:** prove PR graph identity without scanning branch symbols ([c191707](https://github.com/ScriptedAlchemy/tracedecay/commit/c1917076f1b1420ceeeee3dc5d61426522e2efa2))
* **mcp:** use typed Git identity accessors in graph proof ([3770d4f](https://github.com/ScriptedAlchemy/tracedecay/commit/3770d4fa96c96fc401fb0e72144fe7f3809df4a3))

## [1.0.0-beta.108](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.107...v1.0.0-beta.108) (2026-11-17)


### Bug Fixes

* **configuration:** converge a default-held retired proximity threshold ([347fa1b](https://github.com/ScriptedAlchemy/tracedecay/commit/347fa1bc8f112101d493991ebc5003ffe5dc86ae))
* **configuration:** converge a default-held retired proximity threshold ([5a34ee4](https://github.com/ScriptedAlchemy/tracedecay/commit/5a34ee44af9db708cc53f49d2f91dd66b05e13bb))

## [1.0.0-beta.107](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.106...v1.0.0-beta.107) (2026-11-17)


### Features

* **proximity:** retire constant-score threshold controls ([27f43b8](https://github.com/ScriptedAlchemy/tracedecay/commit/27f43b8b50c913dd35618819df163dec94bfc0e4))


### Bug Fixes

* **rusqlite-runtime:** admit stores left by an interrupted checkpoint ([8077869](https://github.com/ScriptedAlchemy/tracedecay/commit/8077869d55cdc2147eff2d764d0afe860d513567))
* **rusqlite-runtime:** admit stores left by an interrupted checkpoint ([49ce939](https://github.com/ScriptedAlchemy/tracedecay/commit/49ce939ed7591eb551ef26d315764df9bca5158d))

## [1.0.0-beta.106](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.105...v1.0.0-beta.106) (2026-11-16)


### Features

* **explorer:** stream request-owned results for exact projects ([5eb0f2c](https://github.com/ScriptedAlchemy/tracedecay/commit/5eb0f2c5dddc6b757dbc661773bba57b967c6758))
* **explorer:** stream results for exact projects ([80ebe1b](https://github.com/ScriptedAlchemy/tracedecay/commit/80ebe1bf65b5708f44a4b4d6df0148cefe024284))


### Bug Fixes

* **explorer:** box streamed source event payload ([7227aeb](https://github.com/ScriptedAlchemy/tracedecay/commit/7227aeb3322272393c649f11a68c282bf84fbb6d))
* **explorer:** close stream review findings ([5207c2b](https://github.com/ScriptedAlchemy/tracedecay/commit/5207c2ba06de92a4bfd82a0dd154dce63dad81e6))
* **explorer:** distinguish cancellation from cleanup failure ([9b183c1](https://github.com/ScriptedAlchemy/tracedecay/commit/9b183c137666389599a211462b3a87a370bade05))
* **explorer:** report stream cleanup failures ([e1a835c](https://github.com/ScriptedAlchemy/tracedecay/commit/e1a835c0703781289d385916d6989c773584de86))

## [1.0.0-beta.105](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.104...v1.0.0-beta.105) (2026-11-15)


### Performance Improvements

* **code-index:** reuse staged read and durability handles ([3372add](https://github.com/ScriptedAlchemy/tracedecay/commit/3372add1c025242d4e1c0cbe0dbe2e24b8047e0a))
* **sessions:** bound flat Codex directory entry traversal ([0405564](https://github.com/ScriptedAlchemy/tracedecay/commit/04055647b0cabd93e76ca7c738f06979ed254716))

## [1.0.0-beta.104](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.103...v1.0.0-beta.104) (2026-11-14)


### Features

* **code-index:** index authenticated Git submodules ([97caca9](https://github.com/ScriptedAlchemy/tracedecay/commit/97caca9f0e53be3649019a469bbb165a1e55ebce))


### Bug Fixes

* **release:** resolve supported runners for immutable tag recovery ([6a8d7e5](https://github.com/ScriptedAlchemy/tracedecay/commit/6a8d7e5264adb391c4665aa89c8cf7a912cedc1c))
* **release:** use supported runners for immutable tag recovery ([aa5b722](https://github.com/ScriptedAlchemy/tracedecay/commit/aa5b722ae3a47bd3028c0e8a521252e0a37bb6b6))

## [1.0.0-beta.103](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.102...v1.0.0-beta.103) (2026-11-14)


### Features

* **codegraph:** improve call tracing and unresolved call evidence ([a8d75f6](https://github.com/ScriptedAlchemy/tracedecay/commit/a8d75f66e5acb610d842e931f95b9783a9b778e2))


### Bug Fixes

* **automation:** attribute ledger tail ownership refusals ([767c5b2](https://github.com/ScriptedAlchemy/tracedecay/commit/767c5b2c6e63b7d0724a81537b1ae95382c764ab))
* **automation:** attribute ledger tail ownership refusals ([5d61bfe](https://github.com/ScriptedAlchemy/tracedecay/commit/5d61bfe3389fa7108027e395a1f6254a80b56fa1))
* **code-extraction:** attribute receiver writes to lexical bindings ([9f46cde](https://github.com/ScriptedAlchemy/tracedecay/commit/9f46cde0c9a3a23affa68e6c3d80dbad76b7940c))
* **diagnostics:** appoint compiler before runtime publication ([2e07cdf](https://github.com/ScriptedAlchemy/tracedecay/commit/2e07cdf21493beca97dbe6ad4b52577add648875))
* **fs:** classify nonregular sealed receipt opens ([4c85732](https://github.com/ScriptedAlchemy/tracedecay/commit/4c8573292f5166520cefc69b0a18e2080d1deb63))
* **graph:** clean failed initial staging receipts ([3606c63](https://github.com/ScriptedAlchemy/tracedecay/commit/3606c631db5f0a5c75ea1522634cb388e968d460))
* **graph:** verify sealed retirement and preserve retry state ([6c5599d](https://github.com/ScriptedAlchemy/tracedecay/commit/6c5599df60b024308ecb24946d63bcbd803b32d5))
* **private-fs:** clean failed Windows pending receipts ([546c8b6](https://github.com/ScriptedAlchemy/tracedecay/commit/546c8b65766baca388947357932da4b8e0bfaec8))
* reconcile relation receipts with dashboard cleanup ([f3e9976](https://github.com/ScriptedAlchemy/tracedecay/commit/f3e9976c66550c47f6ef5d352c23d9c0f4fc702c))
* **retention:** integrate reviewed master changes ([74dc425](https://github.com/ScriptedAlchemy/tracedecay/commit/74dc425346b861499a60c2b8903e3853f33a02b0))
* **retention:** verify GC bootstrap progress and batch writer pages ([d2650cd](https://github.com/ScriptedAlchemy/tracedecay/commit/d2650cdd4714a88aadb8c33d94f920a3fafb0c32))
* **sessions:** end cancelled app-server turns without stdout EOF ([7269bc0](https://github.com/ScriptedAlchemy/tracedecay/commit/7269bc0087090c7cb6207e14ddee689ee75eea76))
* **sessions:** release receipt readers before native publication ([d97ff00](https://github.com/ScriptedAlchemy/tracedecay/commit/d97ff00401594cdb3a085968819e487387c150a9))
* **sqlite:** join failed reader startup before returning pins ([f7a8a1c](https://github.com/ScriptedAlchemy/tracedecay/commit/f7a8a1c85e33000c88075d9c6cf907757067571b))
* **sqlite:** join failed reader startup before returning pins ([0054bb1](https://github.com/ScriptedAlchemy/tracedecay/commit/0054bb175d2f02de2c97a61223b8e686640e2fa1))
* **sqlite:** join failed reader startup before returning pins ([01b0ebb](https://github.com/ScriptedAlchemy/tracedecay/commit/01b0ebb6ac0c720c6e4679e7e8385d707c24620e))


### Performance Improvements

* **sessions:** bound projection queue-head scans per write window ([1d32223](https://github.com/ScriptedAlchemy/tracedecay/commit/1d32223766d8dbbe7dbd6cfb26165ba63caec082))
* **test:** avoid duplicate dashboard relation projections ([4b587bd](https://github.com/ScriptedAlchemy/tracedecay/commit/4b587bd9598eb40b13cce385a2576104b0105c2b))

## [1.0.0-beta.102](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.101...v1.0.0-beta.102) (2026-11-13)


### Bug Fixes

* **sessions:** preserve historical admission FIFO across live wakes ([5a5e857](https://github.com/ScriptedAlchemy/tracedecay/commit/5a5e857a5d2b5f0725f46270b0fcec133711f09b))
* **storage:** stream growth measurements and preserve registry errors ([0923df7](https://github.com/ScriptedAlchemy/tracedecay/commit/0923df7d707af7ab4c31b7c277c758c547cab496))

## [1.0.0-beta.101](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.100...v1.0.0-beta.101) (2026-11-13)


### Bug Fixes

* **code-graph:** retain authenticated proofs across interrupted successors ([ea40275](https://github.com/ScriptedAlchemy/tracedecay/commit/ea4027578e141d0749a109f8b50026a0ab5e877b))
* **daemon:** finish degraded code owners before reset publication ([46e9c79](https://github.com/ScriptedAlchemy/tracedecay/commit/46e9c79d0a6b462a37688f8e066fa084813120d1))
* **diagnostics:** take TypeScript membership from the compiler ([f5cd520](https://github.com/ScriptedAlchemy/tracedecay/commit/f5cd520d48e0c38a80ae90560bc1dcb4e52e99d6))
* **feedback:** attach retained CI and GitHub evidence to local cycles ([bf085e1](https://github.com/ScriptedAlchemy/tracedecay/commit/bf085e1b71c20ba07f6e5176a535a578ba594d84)), closes [#4423](https://github.com/ScriptedAlchemy/tracedecay/issues/4423)
* **feedback:** isolate local diagnostics from remote refresh ([43a459b](https://github.com/ScriptedAlchemy/tracedecay/commit/43a459b10f5e83fd048a83f942f5023fb706b50c))
* **feedback:** serve retained GitHub review state to local feedback ([d6ba33f](https://github.com/ScriptedAlchemy/tracedecay/commit/d6ba33f39dbb60235022cf14f4356face9c9854c)), closes [#4423](https://github.com/ScriptedAlchemy/tracedecay/issues/4423)
* **graph-db:** release small staging generations in one commit ([7043cbf](https://github.com/ScriptedAlchemy/tracedecay/commit/7043cbf28dbbf9440d5d36f9d43876be9c774094))
* **graph-db:** release small staging generations in one commit ([3b0787f](https://github.com/ScriptedAlchemy/tracedecay/commit/3b0787fb4c019589cb53b3a196eb92c4a9d2a110))
* **mcp:** use map_or_default for operation events ([aaf832d](https://github.com/ScriptedAlchemy/tracedecay/commit/aaf832d36b5ec40f3237d4a3ac709483bff67051))
* **runtime:** finish settled owners after their runtime stops ([69e55cb](https://github.com/ScriptedAlchemy/tracedecay/commit/69e55cb3b095d1aa3b54c062816eec13f1963232))
* **rust:** satisfy option mapping lint in Rust 1.100 ([ca95079](https://github.com/ScriptedAlchemy/tracedecay/commit/ca95079c758ba2d7907638caf530e879f096993e))
* **sqlite:** publish complete stores and recover interrupted initialization ([8228cf1](https://github.com/ScriptedAlchemy/tracedecay/commit/8228cf17b22fac36aabe3125b8e7678d0580226a))


### Performance Improvements

* **dashboard:** reuse the SSE identity eviction cursor ([1633915](https://github.com/ScriptedAlchemy/tracedecay/commit/1633915eef63bdc0840e573a465e76f4e58ff58f))
* **dashboard:** reuse the SSE identity eviction cursor ([004e51c](https://github.com/ScriptedAlchemy/tracedecay/commit/004e51c9f8e8b1ed9f58eff32ff0576a2bed2042))

## [1.0.0-beta.100](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.99...v1.0.0-beta.100) (2026-11-11)


### Bug Fixes

* **accounting:** preserve durable credit and monitor failures ([#4852](https://github.com/ScriptedAlchemy/tracedecay/issues/4852)) ([fe2ab9c](https://github.com/ScriptedAlchemy/tracedecay/commit/fe2ab9c9d072a884b82ae1e904fd8f2aa4203a82))
* **cli:** align index progress with Bazel rustfmt ([7218ed2](https://github.com/ScriptedAlchemy/tracedecay/commit/7218ed2638b0d30b4bfb34304be2ac9398387003)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** fence native row rollback from stall watermarks ([9570de7](https://github.com/ScriptedAlchemy/tracedecay/commit/9570de71ca62b33caad151cbc1f2ea799dbac6cf)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** fence rejected text progress before daemon adoption ([88e1715](https://github.com/ScriptedAlchemy/tracedecay/commit/88e17159908b83ec00988627b93febf15dab8328)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** format native rollback watermark check ([020fa2b](https://github.com/ScriptedAlchemy/tracedecay/commit/020fa2babf70f7c029fc74fe90fb7dcbfb415a6f)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** honor real work during blocked progress waits ([32da7d8](https://github.com/ScriptedAlchemy/tracedecay/commit/32da7d8152063988f59854898c5c3feda53fb8da)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** ignore retained text blocks during final graph writes ([48f1e5b](https://github.com/ScriptedAlchemy/tracedecay/commit/48f1e5b3bd7baca1399a746dc4b1c29b815987d4)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** keep final graph writes outside text silence timeout ([e880e8e](https://github.com/ScriptedAlchemy/tracedecay/commit/e880e8e816aefcc42e8a380585af08e48a981f3e)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** preserve concurrent lexical commits during native work ([10dc2fc](https://github.com/ScriptedAlchemy/tracedecay/commit/10dc2fc7ce91326169dbaf40b69a00a593bde798)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** preserve parked cause and remedy during readiness wait ([6edb4af](https://github.com/ScriptedAlchemy/tracedecay/commit/6edb4af07692ae0ae861f17f56b7fc04c83ab2d6)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** preserve successor progress through old text blocks ([29ac2e5](https://github.com/ScriptedAlchemy/tracedecay/commit/29ac2e51e1d088a5352f88fe4eafbb1cea30bd79)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** retain measured text receipts during final graph write ([78d3305](https://github.com/ScriptedAlchemy/tracedecay/commit/78d33055e8b0ebb682541ca53fea1bd87c2cba12)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** track successor capture during final native graph writes ([b19884d](https://github.com/ScriptedAlchemy/tracedecay/commit/b19884d9a1401b07cfdc7747c0b0bb80cd065832)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **cli:** trust typed scheduler refusal during init ([1676b58](https://github.com/ScriptedAlchemy/tracedecay/commit/1676b586bc15ea65741b39dcb95a485df1a9779d)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **code-index:** fence stale progress boundaries ([77eb5fb](https://github.com/ScriptedAlchemy/tracedecay/commit/77eb5fb57e594d1f9e4e7fb4f289ab99b28786c3))
* **code-index:** observe preseal work before guard retirement ([2ad5000](https://github.com/ScriptedAlchemy/tracedecay/commit/2ad500048c4b62c03b4fd8e7c727d06e60712d05)), closes [#4508](https://github.com/ScriptedAlchemy/tracedecay/issues/4508)
* **daemon:** report completed retention jobs at shutdown ([5ed39f0](https://github.com/ScriptedAlchemy/tracedecay/commit/5ed39f0f18fbf57a88d6db4c05710977df792006))
* **dashboard:** discover workspaces by user task ([#4814](https://github.com/ScriptedAlchemy/tracedecay/issues/4814)) ([795e4d1](https://github.com/ScriptedAlchemy/tracedecay/commit/795e4d107ee92b85b7adca333fc7bd34bd287b68))
* **diagnostics:** bind TypeScript reuse to installed compiler bytes ([575a5b0](https://github.com/ScriptedAlchemy/tracedecay/commit/575a5b039b433a18deb0c2f9ba2618d1d52b44e7))
* **diagnostics:** bound compiler directory traversal ([7008b4d](https://github.com/ScriptedAlchemy/tracedecay/commit/7008b4de03c2c0497eff6ef1ea5e75524bbd8df2))
* **diagnostics:** recheck when TypeScript toolchain changes ([5eef249](https://github.com/ScriptedAlchemy/tracedecay/commit/5eef2490404e8313cdf1aa8c28c646af9eb1059d))
* **diagnostics:** retain build-info lock through compiler reaping ([3ffc9f9](https://github.com/ScriptedAlchemy/tracedecay/commit/3ffc9f936138ed071b810721ca3c0f6b38462488))
* **diagnostics:** serialize shared TypeScript build-info checks ([3dc5d69](https://github.com/ScriptedAlchemy/tracedecay/commit/3dc5d6943456432d4e5c3132dd6f46061e116c7d))
* **doctor:** retain project root liveness in bounded findings ([2c0c240](https://github.com/ScriptedAlchemy/tracedecay/commit/2c0c2405059388491417a982eb465dcbba4bb21b))
* **graph:** check budget after sealed row projection ([f27944d](https://github.com/ScriptedAlchemy/tracedecay/commit/f27944dad47ee660c00d32a19d867a7da4e95d4f)), closes [#4532](https://github.com/ScriptedAlchemy/tracedecay/issues/4532)
* **graph:** preserve deadlines after seal open filesystem probes ([cbdf2f0](https://github.com/ScriptedAlchemy/tracedecay/commit/cbdf2f01f96ee2fd6e22b410872ae543f0819d45)), closes [#4532](https://github.com/ScriptedAlchemy/tracedecay/issues/4532)
* **graph:** preserve deadlines after seal retirement probes ([47ad1a1](https://github.com/ScriptedAlchemy/tracedecay/commit/47ad1a13395645d2c98a2e9c15b890c8ef920369))
* **graph:** preserve final seal validation deadlines ([295fede](https://github.com/ScriptedAlchemy/tracedecay/commit/295fede7fb6dc4e7a3f9461ccf95da4b3e4c03b0)), closes [#4532](https://github.com/ScriptedAlchemy/tracedecay/issues/4532)
* **graph:** recheck Windows seal identity deadlines ([7d3d479](https://github.com/ScriptedAlchemy/tracedecay/commit/7d3d4791e022f5758a366b44d1de65da58266ffc))
* **hooks:** bind Stop retries to exact intent receipts ([40429e9](https://github.com/ScriptedAlchemy/tracedecay/commit/40429e956240e153922f705366bb93fcd2b03f3e))
* **hooks:** settle delivered stop intent retries ([1626719](https://github.com/ScriptedAlchemy/tracedecay/commit/1626719335723f43c54e17271a047fb318d78e47))
* **lcm:** serialize summary publication per store and session ([#4830](https://github.com/ScriptedAlchemy/tracedecay/issues/4830)) ([8e7719e](https://github.com/ScriptedAlchemy/tracedecay/commit/8e7719e60fb3bd7e6ff03a2f0803e7c13855c3a5))
* **lsp:** admit acknowledgement receipts off the session lock ([b9d9df5](https://github.com/ScriptedAlchemy/tracedecay/commit/b9d9df58cc3551c262b97bf1c9595c060e6ac33e))
* **lsp:** admit acknowledgement receipts off the session lock ([f528034](https://github.com/ScriptedAlchemy/tracedecay/commit/f528034599026d5eeae9bd9b067321f399e4a876))
* **lsp:** propagate receipt tracing through native work ([297d9e2](https://github.com/ScriptedAlchemy/tracedecay/commit/297d9e224aba09b932180b9874f31d2ac4dd8296))
* **lsp:** retain claimed receipts through owner retirement ([c74b911](https://github.com/ScriptedAlchemy/tracedecay/commit/c74b911af1cdf21013bc184350d4c28c8180db1f))
* **maintenance:** release queued retention resources ([a166fb8](https://github.com/ScriptedAlchemy/tracedecay/commit/a166fb847bacbb78d08ad5333d0e4122a1f89b33))
* **maintenance:** release queued retention resources ([6b33c86](https://github.com/ScriptedAlchemy/tracedecay/commit/6b33c86380abde0a836c11cd17e6f75361a93432))
* **retention:** actively own queued maintenance work ([5618857](https://github.com/ScriptedAlchemy/tracedecay/commit/5618857159c87674533f8d11b407741d70de4763))
* **retention:** admit terminal pages through shared store jobs ([4baadf2](https://github.com/ScriptedAlchemy/tracedecay/commit/4baadf2340dfabc7852c6242fb37a655b3242807))
* **retention:** preserve progress across contended stores ([4339b7c](https://github.com/ScriptedAlchemy/tracedecay/commit/4339b7c2578fd7ade36331f9c6e7716736fc664d))
* **sessions:** read the native base before leasing SQLite ([e1eda3d](https://github.com/ScriptedAlchemy/tracedecay/commit/e1eda3d2554ee1f5d3448209d2fc8cd0334e339b))
* **sessions:** retain the cause of cold Git sync failures ([cd08671](https://github.com/ScriptedAlchemy/tracedecay/commit/cd086715251daaf247491ca97a497d5cb7901106))
* **sessions:** serve live projection during historical ingest ([d260a49](https://github.com/ScriptedAlchemy/tracedecay/commit/d260a49faab982e1efbd812abe91686efbaa4fb8))
* **sqlite:** bound cancellable row chunk carry updates ([45d908d](https://github.com/ScriptedAlchemy/tracedecay/commit/45d908d39881450ccc768481605bbc7f1356608a))
* **sqlite:** bound clone payload ordinal restoration ([f835a9e](https://github.com/ScriptedAlchemy/tracedecay/commit/f835a9e2b5117e83cad20681e7b24df1a52255fb))
* **sqlite:** bound lexical carry updates to prevent TEMP spills ([755344d](https://github.com/ScriptedAlchemy/tracedecay/commit/755344d113f7a807605243eebd1919816445a0c5))
* **sqlite:** honor interruption through clone payload completion ([60d9f25](https://github.com/ScriptedAlchemy/tracedecay/commit/60d9f25969312b3c3afdcbb050fdd57032e5b96a))
* **sqlite:** preserve literal chunk keys during bounded carry ([8631a63](https://github.com/ScriptedAlchemy/tracedecay/commit/8631a6331935e5e997b24f679f4d7fbb2f5213be))
* **sqlite:** repair clone TEMP regression and Bazel formatting ([21b2fd4](https://github.com/ScriptedAlchemy/tracedecay/commit/21b2fd47a3616bf8436d6cd02f447130500e48ca))
* **sqlite:** satisfy Bazel formatting and strict Clippy ([f91b68a](https://github.com/ScriptedAlchemy/tracedecay/commit/f91b68a22b97ab1697cd15e8d0f90e304b97deea))
* **sqlite:** settle accepted writes when store file disappears ([baab26e](https://github.com/ScriptedAlchemy/tracedecay/commit/baab26e867746d99e5f0dca3a1c148cda0e96c68)), closes [#4481](https://github.com/ScriptedAlchemy/tracedecay/issues/4481)
* **sqlite:** settle unread writes on vacuum fault ([b09a1e7](https://github.com/ScriptedAlchemy/tracedecay/commit/b09a1e7263c28960d37babca4bfff88f36d75651))
* **stack:** bind provider reads to their scope registration ([ffc6c6b](https://github.com/ScriptedAlchemy/tracedecay/commit/ffc6c6bf4bd368d999696b1f89008d83b109e5d0))
* **stack:** bound terminal GitHub delivery history ([fd8ae17](https://github.com/ScriptedAlchemy/tracedecay/commit/fd8ae17941b6e15819381903e344d86d49a4d2ec))
* **stack:** isolate bounded retention and remove inert test drops ([daa0bb5](https://github.com/ScriptedAlchemy/tracedecay/commit/daa0bb5f672912748f80a08ff91df7b0a676d7c0))
* **stack:** publish disabled policy after scope changes ([ca153b6](https://github.com/ScriptedAlchemy/tracedecay/commit/ca153b653f4b4399a6fa9ee412d7c236dea2d34d))
* **stack:** publish observations and drift atomically ([#4820](https://github.com/ScriptedAlchemy/tracedecay/issues/4820)) ([8f74474](https://github.com/ScriptedAlchemy/tracedecay/commit/8f744748e5def2cae122f81122af322cdb00f1bb))
* **stack:** retire terminal deliveries in store retention ([5df9b1a](https://github.com/ScriptedAlchemy/tracedecay/commit/5df9b1a0c67d073090369a279c271d53164ab5e7))
* **stack:** run terminal cleanup without optional retention ([e8392ce](https://github.com/ScriptedAlchemy/tracedecay/commit/e8392ce0c2714655ac9444d22f9def43c6f98c1f))
* **storage:** compile and format writer fault regressions ([86a61da](https://github.com/ScriptedAlchemy/tracedecay/commit/86a61da37342910c788d54d90678b1f4028d46ad))
* **storage:** preserve idle reclaim and LCM retry backoff ([25a6ce9](https://github.com/ScriptedAlchemy/tracedecay/commit/25a6ce9ad5790b64e9297d56936a12ac035fd1ad))
* **storage:** preserve vacuum cleanup errors after failed commits ([3d62dde](https://github.com/ScriptedAlchemy/tracedecay/commit/3d62dded169529f9473ae2d3ea867c3de3e96c2d)), closes [#4481](https://github.com/ScriptedAlchemy/tracedecay/issues/4481)
* **storage:** retire faulted SQLite writers with live clients ([ce06bfc](https://github.com/ScriptedAlchemy/tracedecay/commit/ce06bfc59ef965866c2c1bead9cab610a12120e1))
* **storage:** settle unexecuted batches after writer faults ([3b94037](https://github.com/ScriptedAlchemy/tracedecay/commit/3b94037b3f12b5574fb5d0bdf365b7d390e5c179)), closes [#4481](https://github.com/ScriptedAlchemy/tracedecay/issues/4481)
* **streams:** refuse completed terminal for unrecorded tests ([6c35f53](https://github.com/ScriptedAlchemy/tracedecay/commit/6c35f53c099b8b4696b78e68670537dc2465e6c2))


### Performance Improvements

* **code-index:** skip unrelated sealed evidence on sparse edits ([3d7e6ac](https://github.com/ScriptedAlchemy/tracedecay/commit/3d7e6acc33c9dea8ef9cb745cb7da4c3ff9181ef))
* **graph:** avoid duplicate pathname stat and time segment opens ([491205f](https://github.com/ScriptedAlchemy/tracedecay/commit/491205f513dc46dba5af040ba37e2e08b4f56a30))
* **graph:** buffer bounded attachment header reads ([32a10ea](https://github.com/ScriptedAlchemy/tracedecay/commit/32a10ea791a0775c96829aec9d1bd727890b3289)), closes [#4532](https://github.com/ScriptedAlchemy/tracedecay/issues/4532)
* **graph:** read layered attachment pages once ([50dfcfc](https://github.com/ScriptedAlchemy/tracedecay/commit/50dfcfc316d1162b9fc69e44ce05d984e670bf22)), closes [#4532](https://github.com/ScriptedAlchemy/tracedecay/issues/4532)
* **sessions:** avoid idle deferred-receipt scans ([#4810](https://github.com/ScriptedAlchemy/tracedecay/issues/4810)) ([2f9d659](https://github.com/ScriptedAlchemy/tracedecay/commit/2f9d65923c527f0dd52c161c7d6d1a1f079f2cb8))

## [1.0.0-beta.99](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.98...v1.0.0-beta.99) (2026-11-09)


### Features

* **analytics:** serve the recorded failure reason on the recent tape ([ba6b712](https://github.com/ScriptedAlchemy/tracedecay/commit/ba6b7123ba4720ff05285e5638ba605764d8ec1a))
* **evals:** support secure bearer authentication for HTTP qualification ([c2aba7c](https://github.com/ScriptedAlchemy/tracedecay/commit/c2aba7c2c053dd92598acef1cabebfff8021897a))


### Bug Fixes

* **analytics:** read automation truncation from the ledger page ([02eba51](https://github.com/ScriptedAlchemy/tracedecay/commit/02eba51395e1100ab92504deae5f9236761b75f3))
* **analytics:** stop reporting absent authorities as zero ([564d244](https://github.com/ScriptedAlchemy/tracedecay/commit/564d244650775614283afcadfe2c3422365af154))
* **automation:** report a reset-blocked scheduler instead of configured ([da9fdf8](https://github.com/ScriptedAlchemy/tracedecay/commit/da9fdf8082f063ea0fb42a74a8cba0bb43f366b1))
* **automation:** stop retrying blocked scheduler ticks ([8dd26c6](https://github.com/ScriptedAlchemy/tracedecay/commit/8dd26c68c694f782584844f2792f67f1e763f72c))
* **build:** clear root clippy failures on this branch ([2117618](https://github.com/ScriptedAlchemy/tracedecay/commit/21176185c1017a74d7ebdda8284604b84a4f0a83))
* **ci:** format SQLite TEMP regressions ([a9c68c2](https://github.com/ScriptedAlchemy/tracedecay/commit/a9c68c2ba2b203e2a1e7d005a409f89b81c41274))
* **ci:** preserve hosted macOS DNS during fleet setup ([53928aa](https://github.com/ScriptedAlchemy/tracedecay/commit/53928aad92070e08a6cd8762ed65b13e8a8dc118))
* **ci:** prevent cross-workload dependency restore fallbacks ([7aca898](https://github.com/ScriptedAlchemy/tracedecay/commit/7aca89888144756f6f762f30ff967e1cbfa97b71))
* **ci:** restore hosted macOS DNS after fleet enrollment ([a994819](https://github.com/ScriptedAlchemy/tracedecay/commit/a994819625b87258992654586ce8f9a89940b78c))
* **ci:** use the job token for pinned launcher downloads ([1827ffb](https://github.com/ScriptedAlchemy/tracedecay/commit/1827ffbc448eb3bae53f4259f8c85b8e4ba00ae3))
* **dashboard:** nest scheduler census store patterns ([a2ba26e](https://github.com/ScriptedAlchemy/tracedecay/commit/a2ba26eb3145dd41e1d0d80c78e3c70637ce6dfd))
* **evals:** atomically publish scored summaries ([c4ed744](https://github.com/ScriptedAlchemy/tracedecay/commit/c4ed744789e341a44592a7f7b44c479982cc50be))
* **evals:** bind HTTP scoring labels to recorded case annotations ([11f4f62](https://github.com/ScriptedAlchemy/tracedecay/commit/11f4f62125a43c263ab77edf41590bf16c671c3d)), closes [#4535](https://github.com/ScriptedAlchemy/tracedecay/issues/4535)
* **evals:** constrain HTTP decisions to the selected endpoint ([682b66f](https://github.com/ScriptedAlchemy/tracedecay/commit/682b66fa304746df1312512d52362c6cd7d052f5))
* **evals:** hold writer lock through completed publication ([fd5217f](https://github.com/ScriptedAlchemy/tracedecay/commit/fd5217fb0d94d88dd2cebbd5d4b180bce5810127))
* **evals:** preserve foreign files during link probes ([c4f0871](https://github.com/ScriptedAlchemy/tracedecay/commit/c4f087192889515bc69a4aadc500569f7b77790d))
* **evals:** preserve recorded runs instead of inventing hybrid costs ([6f60e58](https://github.com/ScriptedAlchemy/tracedecay/commit/6f60e58b4080b552c59b8da20281048d4cb1dd7c))
* **evals:** publish complete HTTP results without partial files ([a03aca4](https://github.com/ScriptedAlchemy/tracedecay/commit/a03aca4b95b17955f46498d2cbe43675094b8d91))
* **evals:** refuse HTTP scoring without experiment identity ([5b97b7e](https://github.com/ScriptedAlchemy/tracedecay/commit/5b97b7e4eae351d538d2cc8398cd23c363555ad1)), closes [#4535](https://github.com/ScriptedAlchemy/tracedecay/issues/4535)
* **evals:** refuse nonregular HTTP resume files ([af7fb3f](https://github.com/ScriptedAlchemy/tracedecay/commit/af7fb3fc4584b7f8b2ea42eb381d8e73318b2c20)), closes [#4535](https://github.com/ScriptedAlchemy/tracedecay/issues/4535)
* **evals:** refuse unsupported atomic result volumes ([990e9ba](https://github.com/ScriptedAlchemy/tracedecay/commit/990e9bacc92beeea4593caac92b440e6eb4f5433))
* **evals:** reject inconsistent calibrated score evidence ([569184b](https://github.com/ScriptedAlchemy/tracedecay/commit/569184b8a228e9399a1bd3e76b5c99778145c911))
* **evals:** reject malformed scoring evidence ([daa3f7a](https://github.com/ScriptedAlchemy/tracedecay/commit/daa3f7a106ba8413cfa2d4a3e1b590f2f50eff0f))
* **evals:** require HTTP transport for decision evidence ([f02c6f5](https://github.com/ScriptedAlchemy/tracedecay/commit/f02c6f5fee335b2226e2c0fb699b0fad6c45481b))
* **evals:** serialize concurrent HTTP result resumes ([62fa329](https://github.com/ScriptedAlchemy/tracedecay/commit/62fa329c0aaa0760089d09aa84f8ad5c4bdcd728))
* **evals:** validate dataset before HTTP inference ([a83262f](https://github.com/ScriptedAlchemy/tracedecay/commit/a83262ffebbf1340544400e104e860c7d049330b)), closes [#4535](https://github.com/ScriptedAlchemy/tracedecay/issues/4535)
* **evals:** validate typed HTTP decisions before recording results ([9caa3fc](https://github.com/ScriptedAlchemy/tracedecay/commit/9caa3fcfdf3555fb160ae7641933da61805ac201))
* **evals:** verify HTTP score experiment fingerprints ([7194f4d](https://github.com/ScriptedAlchemy/tracedecay/commit/7194f4d963134a322a3ce926afe7dfb9518c9937))
* **explorer:** cancel superseded and abandoned query runs ([856fad2](https://github.com/ScriptedAlchemy/tracedecay/commit/856fad24bd86a54fceebfb027e3695f574f44352))
* **explorer:** cancel superseded query admissions ([adf0220](https://github.com/ScriptedAlchemy/tracedecay/commit/adf02208ff40f4ae4fd8f975cb31ace772dd577a))
* **explorer:** claim admitted runs before callbacks yield ([9f37cac](https://github.com/ScriptedAlchemy/tracedecay/commit/9f37cac958ebe4d6d154b24127e285a83bcff8b5))
* **explorer:** keep terminal effect dependencies precise ([87a5dff](https://github.com/ScriptedAlchemy/tracedecay/commit/87a5dffcbeb43df9bc0687475440c0be47ff1a72))
* **global-db:** name drifted workflow schema objects in refusals ([29a6f0c](https://github.com/ScriptedAlchemy/tracedecay/commit/29a6f0c3f14b5899fc00a94b08eeaeb5ffa18c61))
* **global-db:** report a retrying workflow upgrade as retrying ([239ae2f](https://github.com/ScriptedAlchemy/tracedecay/commit/239ae2f8df7575ebf07e3aa3810b183b03971655))
* **global-db:** retry a failed workflow upgrade in its own task ([5ea4ee2](https://github.com/ScriptedAlchemy/tracedecay/commit/5ea4ee26b09da26c405d18d3e15d58fa61a42015))
* **global-db:** stop census rewriting published artifact rows ([8a0dbd0](https://github.com/ScriptedAlchemy/tracedecay/commit/8a0dbd0b9d55bc0dfb16316dfdb2dbdb46c4ea19))
* **global-db:** upgrade published workflow artifact table in place ([fd310d6](https://github.com/ScriptedAlchemy/tracedecay/commit/fd310d6108c17ab15c03db0d586b666ee5332de8))
* **global-db:** upgrade published workflow table in background ([1dba4d9](https://github.com/ScriptedAlchemy/tracedecay/commit/1dba4d971ef940f158c58c32c68a88150fb31b5b))
* **hints:** match repository discovery on whole words ([284e84f](https://github.com/ScriptedAlchemy/tracedecay/commit/284e84ffb2c07fbb8697d34e13daffefdd9e4e9a))
* integrate storage, workflow, retention and evaluation repairs ([684f9b7](https://github.com/ScriptedAlchemy/tracedecay/commit/684f9b7e6280d6e79336af86ca8c865e790095e3))
* **intent:** preserve admitted subagent handoff action evidence ([ea17e50](https://github.com/ScriptedAlchemy/tracedecay/commit/ea17e50a827cafae72bd2306d2747fa56a9923cb))
* **intent:** preserve admitted subagent handoff action evidence ([55695a9](https://github.com/ScriptedAlchemy/tracedecay/commit/55695a9a16d3adb0bcf2ae9a7f6f5c8fbf70380f))
* **intent:** trust tool calls only from assistant transcript rows ([dd4d9b5](https://github.com/ScriptedAlchemy/tracedecay/commit/dd4d9b57ac79ec442963bf559bdf79ff42912b7d))
* **projection:** isolate SQLite TEMP preflight and integrity fixes ([be2e134](https://github.com/ScriptedAlchemy/tracedecay/commit/be2e1349c63f6834922a23c2f12ac8002431d99f))
* **projection:** remove SQLite TEMP output preflight ([1c3344e](https://github.com/ScriptedAlchemy/tracedecay/commit/1c3344ecace1cca520ff4d245225b680f5a45b34)), closes [#4152](https://github.com/ScriptedAlchemy/tracedecay/issues/4152)
* **projection:** verify canonical bodies before rebuild activation ([d5a9ef5](https://github.com/ScriptedAlchemy/tracedecay/commit/d5a9ef5e8c741eef529c5518851a88b5100fc182))
* recover workflow stores and repair agent runtime behavior ([45d50cc](https://github.com/ScriptedAlchemy/tracedecay/commit/45d50ccc720d7833007f753af54a02c79de50065))
* **release:** keep SDK build credentials out of nested actions ([962f1fb](https://github.com/ScriptedAlchemy/tracedecay/commit/962f1fb1d8cf8d77edeeb3005fea8bb1e5faf6d5))
* **release:** keep SDK build credentials out of nested actions ([33be49e](https://github.com/ScriptedAlchemy/tracedecay/commit/33be49ebd92d1d19e420a077df8a956be7a47947))
* **retention:** bound active pointer reads in storage reports ([#4809](https://github.com/ScriptedAlchemy/tracedecay/issues/4809)) ([ca8ffa5](https://github.com/ScriptedAlchemy/tracedecay/commit/ca8ffa5dbf750aed7f06f80432742a8f526a9543))
* **retention:** preserve unsafe orphans without starving GC ([#4752](https://github.com/ScriptedAlchemy/tracedecay/issues/4752)) ([12d327b](https://github.com/ScriptedAlchemy/tracedecay/commit/12d327bdd5479a51356cabfa9f63740e5b2c4da2))
* **retention:** release scope scans before quarantine ([29196f8](https://github.com/ScriptedAlchemy/tracedecay/commit/29196f83399e91201b1c9db24ee730ca90ed6b09))
* **retention:** resume bounded artifact scans across ticks ([b16b584](https://github.com/ScriptedAlchemy/tracedecay/commit/b16b584b7044ff16010ddaa72014ced716d92db4))
* **runtime:** preserve bootstrap refusals and storage deadlines ([e675fd0](https://github.com/ScriptedAlchemy/tracedecay/commit/e675fd08495a0b5a50255ba8a0be1feeed919fef))
* **scout:** accept bounded rounding across choice options ([ad525ff](https://github.com/ScriptedAlchemy/tracedecay/commit/ad525ff9449c69c7f1aa47eb54ccca5a258bd9bd))
* **scout:** reject explicitly malformed answer type tags ([696df68](https://github.com/ScriptedAlchemy/tracedecay/commit/696df68bec12ff598e859e0d0e1fca27d277b22e))
* **scout:** validate choice distributions and picked labels ([8e4c451](https://github.com/ScriptedAlchemy/tracedecay/commit/8e4c45184e8e77fae33136c43ac879728f600961))
* **sessions:** park blocked history through its idle backoff ([#4755](https://github.com/ScriptedAlchemy/tracedecay/issues/4755)) ([e5eecc5](https://github.com/ScriptedAlchemy/tracedecay/commit/e5eecc50cb1ecfa0a521ddf1f5d2daa0ca2ced88))
* **sessions:** preserve profile Codex coverage on shared scan waits ([#4757](https://github.com/ScriptedAlchemy/tracedecay/issues/4757)) ([f172e4e](https://github.com/ScriptedAlchemy/tracedecay/commit/f172e4ed74066c9c72d8b89f39124c04f7cf7f97))
* **sqlite:** centralize shared-pin teardown at attachment ([e8f20f0](https://github.com/ScriptedAlchemy/tracedecay/commit/e8f20f072a51db001818b5d8ef89e7b88977d89e))
* **sqlite:** preserve POSIX locks for verified readers ([#4803](https://github.com/ScriptedAlchemy/tracedecay/issues/4803)) ([66963c8](https://github.com/ScriptedAlchemy/tracedecay/commit/66963c8bb1d44816b5c1f7aeb67a53458ea83dfd))
* **sqlite:** reclaim dropped TEMP pages without deleting live state ([d6acbc4](https://github.com/ScriptedAlchemy/tracedecay/commit/d6acbc49f79187673dfd1ba037074ca094726d87))
* **sqlite:** reclaim dropped TEMP pages without resetting live state ([8d707da](https://github.com/ScriptedAlchemy/tracedecay/commit/8d707da366004711cd21e8b1a803fa567eefc505))
* **sqlite:** refuse reader locators after shared pin release ([d83bc0e](https://github.com/ScriptedAlchemy/tracedecay/commit/d83bc0e5e387d610f3bbadd6ac4ce27e7331fa0d))
* **sqlite:** release shared lost-file pins after workers exit ([4755a36](https://github.com/ScriptedAlchemy/tracedecay/commit/4755a36ed52eb05d0a11f8259a82b1fa656b13ed))
* **sqlite:** share pinned descriptors across live workers ([ac6047e](https://github.com/ScriptedAlchemy/tracedecay/commit/ac6047e23848268d097af94f50c67e1c9fd8e581))
* **status:** disclose blocked history despite healthy ingest coverage ([#4758](https://github.com/ScriptedAlchemy/tracedecay/issues/4758)) ([109b151](https://github.com/ScriptedAlchemy/tracedecay/commit/109b151288ceb86b8d88e84fb37e2ec157b05ae1))
* **storage:** avoid POSIX lock loss in daemon size reports ([715c7bb](https://github.com/ScriptedAlchemy/tracedecay/commit/715c7bb91bd1032bdebfd8d9cbc91c41f1f69225))
* **storage:** preserve daemon locks in project reports ([4b95aa6](https://github.com/ScriptedAlchemy/tracedecay/commit/4b95aa639cac272e9f23c6e8ebd731e94ae9a3ee))
* **storage:** preserve durable vacuum modes during maintenance ([3a3ecf4](https://github.com/ScriptedAlchemy/tracedecay/commit/3a3ecf40eb9712487ab787bbc05adf7a75e27c09))
* **storage:** update report tests for safe sampling policy ([4d7cd95](https://github.com/ScriptedAlchemy/tracedecay/commit/4d7cd9543b28141547cfdf54188674c4f77799d4))
* **work:** admit output authority before provider effects ([14d7608](https://github.com/ScriptedAlchemy/tracedecay/commit/14d7608556f74263d306a9a5d88e31e6b21b7b81))


### Performance Improvements

* **evals:** avoid quadratic AUC and leave-one-out rescans ([d479d1b](https://github.com/ScriptedAlchemy/tracedecay/commit/d479d1bfa5e382da5680b769b972836de7926ae2)), closes [#4535](https://github.com/ScriptedAlchemy/tracedecay/issues/4535)
* **proximity:** use bounded caller adjacency for qualitative hints ([#4790](https://github.com/ScriptedAlchemy/tracedecay/issues/4790)) ([cf54e03](https://github.com/ScriptedAlchemy/tracedecay/commit/cf54e0322bf574ae32068d6330bceff4426cea3d))
* **sessions:** amortize Codex admission gate cleanup ([8cd3391](https://github.com/ScriptedAlchemy/tracedecay/commit/8cd33915f984d2edf3c7ed2cee533787488325f8))
* **sessions:** skip empty JSONL scope resolution on re-offer ([c231fb7](https://github.com/ScriptedAlchemy/tracedecay/commit/c231fb7219f8fc2f334b911ada656bdb2c6e13a4))
* **sessions:** skip settled Codex directory scans ([0497fd8](https://github.com/ScriptedAlchemy/tracedecay/commit/0497fd83086872ca6edfa7cad01f5a300414d255))

## [1.0.0-beta.98](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.97...v1.0.0-beta.98) (2026-11-04)


### Bug Fixes

* **code-index:** reserve settlement time across callable rewarm probes ([#4750](https://github.com/ScriptedAlchemy/tracedecay/issues/4750)) ([2c408f7](https://github.com/ScriptedAlchemy/tracedecay/commit/2c408f7ca5e4734a44d164878b1eb1d895abdd3a))

## [1.0.0-beta.97](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.96...v1.0.0-beta.97) (2026-11-04)


### Features

* consolidate pending storage, search, and session changes ([d2279cf](https://github.com/ScriptedAlchemy/tracedecay/commit/d2279cf27a2933a22e2211a0dc311e7353c2ed95))
* consolidate pending TraceDecay changes ([cbe2de3](https://github.com/ScriptedAlchemy/tracedecay/commit/cbe2de35f9b7a9ed3b184db9253fdd44c540a101))


### Bug Fixes

* **accounting:** commit token savings through the project store ([#4698](https://github.com/ScriptedAlchemy/tracedecay/issues/4698)) ([16f4368](https://github.com/ScriptedAlchemy/tracedecay/commit/16f436862d9d5cda5c8faf9e532b6f4cc15c4842))
* **accounting:** distinguish display read failure from write admission ([0a9801f](https://github.com/ScriptedAlchemy/tracedecay/commit/0a9801f5395663504f74127fd44649e35bfae92b))
* **accounting:** integrate durable baseline recovery ([0d28b76](https://github.com/ScriptedAlchemy/tracedecay/commit/0d28b76d32e49910a4785b91e7fa1e3d9f7a8b41))
* **accounting:** persist savings after baseline read failure ([590208a](https://github.com/ScriptedAlchemy/tracedecay/commit/590208a7bb470f719e2b7f55213bb2433bcb8def))
* **build:** preserve code-index runtime recursion budget ([#4703](https://github.com/ScriptedAlchemy/tracedecay/issues/4703)) ([9f2e64b](https://github.com/ScriptedAlchemy/tracedecay/commit/9f2e64b42b19d8f8756eda1b641caf606383d91c))
* **ci:** reduce Bazel runner disk usage across workflows ([10fbc92](https://github.com/ScriptedAlchemy/tracedecay/commit/10fbc92af953c1e157e48811c5b313eef9a75b1a))
* **ci:** repair composite action metadata after runner changes ([468b03c](https://github.com/ScriptedAlchemy/tracedecay/commit/468b03c8044d2d324de6f54705f3f121d2acf509))
* **cli:** clarify readiness and configuration refusals ([#4702](https://github.com/ScriptedAlchemy/tracedecay/issues/4702)) ([32afec6](https://github.com/ScriptedAlchemy/tracedecay/commit/32afec6f67644f4c9a9e777f757709557367b23a))
* **code-index:** bound callable graph rewarm waits ([b484bc8](https://github.com/ScriptedAlchemy/tracedecay/commit/b484bc84182efadc20c98c96bd105a64efdf7a7b))
* **doctor:** surface retained graph corruption verdicts ([#4700](https://github.com/ScriptedAlchemy/tracedecay/issues/4700)) ([adbf0e3](https://github.com/ScriptedAlchemy/tracedecay/commit/adbf0e391bd7d2e378916f98636a8d787dfb6dd4))
* **evals:** bind HTTP resumes to experiment identity ([#4707](https://github.com/ScriptedAlchemy/tracedecay/issues/4707)) ([ea6fffa](https://github.com/ScriptedAlchemy/tracedecay/commit/ea6fffa848add0dc1dc7b4bbc36582f524686efb))
* **global-db:** classify drifted observation attachments before GC ([3fa508f](https://github.com/ScriptedAlchemy/tracedecay/commit/3fa508f2468366b67d5cf00b12f17f6a8c167ec5))
* **graph:** keep rewarm probes off async workers ([76e784c](https://github.com/ScriptedAlchemy/tracedecay/commit/76e784c49a0eea687aa8155c3b85964ee09bc8a6))
* **graph:** return warming before rewarm dispatch deadline ([#4709](https://github.com/ScriptedAlchemy/tracedecay/issues/4709)) ([ba5f8dc](https://github.com/ScriptedAlchemy/tracedecay/commit/ba5f8dc0856270453d82fec68e888c6775a5a887))
* **lcm:** retain short data URI replay representations ([f2f111f](https://github.com/ScriptedAlchemy/tracedecay/commit/f2f111f3f7fb436d2ba739d9382414fc033e284e))
* **lcm:** stop idle scoped retention from requeuing itself ([0343b7c](https://github.com/ScriptedAlchemy/tracedecay/commit/0343b7ccc5fa2ecf9cce5379e776e6c40e2cdfdd))
* **project:** adopt moved stores by explicit identity ([#4701](https://github.com/ScriptedAlchemy/tracedecay/issues/4701)) ([ba90ba5](https://github.com/ScriptedAlchemy/tracedecay/commit/ba90ba57eb65530cb70acb1d9541b9ac3373e08d))
* **release:** exclude unapproved beta.97 from consolidation ([0b93806](https://github.com/ScriptedAlchemy/tracedecay/commit/0b93806e1521eebcb81274515ee40cbe4f9f47bb))
* **retention:** publish durable sources for comparable read probes ([e28de39](https://github.com/ScriptedAlchemy/tracedecay/commit/e28de3985e248a252f53d9913056e5ecb81f7c42))
* **scout:** separate prompt inference from observed actions ([#4699](https://github.com/ScriptedAlchemy/tracedecay/issues/4699)) ([2388749](https://github.com/ScriptedAlchemy/tracedecay/commit/23887493a2bd75b03117339cad12b21438dcba6b))
* **scout:** validate complete choice probability contracts ([#4690](https://github.com/ScriptedAlchemy/tracedecay/issues/4690)) ([65ddc06](https://github.com/ScriptedAlchemy/tracedecay/commit/65ddc060db753dfcb13362f3ec3ed5c4c3a006dd))
* **sessions:** retry temporal publication before summary admission ([50fbef3](https://github.com/ScriptedAlchemy/tracedecay/commit/50fbef3ef38b3cc114a2be39fb2f3d5edeaeea67))
* **sqlite:** release lost-file pins during health observation ([317f03c](https://github.com/ScriptedAlchemy/tracedecay/commit/317f03c882b00555fb4d1402b7fc63add8ecb738))
* **storage:** refuse drifted observations before GC trigger repair ([e71ed2d](https://github.com/ScriptedAlchemy/tracedecay/commit/e71ed2dcbc2a30ab0fc6346c27faafdfeaee175b))
* **typescript:** recheck incomplete configuration inputs ([#4708](https://github.com/ScriptedAlchemy/tracedecay/issues/4708)) ([402628a](https://github.com/ScriptedAlchemy/tracedecay/commit/402628a33e6c56d1355827a29443b1f6ec24e401))


### Performance Improvements

* **sessions:** avoid detached Codex dispatch and trace per-rollout phases ([#4706](https://github.com/ScriptedAlchemy/tracedecay/issues/4706)) ([68c1dd5](https://github.com/ScriptedAlchemy/tracedecay/commit/68c1dd55eae6f505a05a0b094559aff2c9f7fb44))

## [1.0.0-beta.96](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.95...v1.0.0-beta.96) (2026-11-03)


### Bug Fixes

* **code-index:** retain panic input identity through quarantine ([#4686](https://github.com/ScriptedAlchemy/tracedecay/issues/4686)) ([105cdd4](https://github.com/ScriptedAlchemy/tracedecay/commit/105cdd4d2e2bead60bfbb56073351ec582c73845))
* **graph:** release abandoned retirement reservations ([#4688](https://github.com/ScriptedAlchemy/tracedecay/issues/4688)) ([a151f6c](https://github.com/ScriptedAlchemy/tracedecay/commit/a151f6cb8d6e07eea8f9876a970cabe4d9e2e3ab))
* **lsp:** retire abandoned workspace diagnostic operations ([#4685](https://github.com/ScriptedAlchemy/tracedecay/issues/4685)) ([bd7d3fc](https://github.com/ScriptedAlchemy/tracedecay/commit/bd7d3fc832a56f22eed19d7029dc5398f97964ed))

## [1.0.0-beta.95](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.94...v1.0.0-beta.95) (2026-11-01)


### Bug Fixes

* **automation:** take a shared lock for run-ledger reads ([#4669](https://github.com/ScriptedAlchemy/tracedecay/issues/4669)) ([9f37889](https://github.com/ScriptedAlchemy/tracedecay/commit/9f378896e95a04217d693d42889efe3e56744b4f))
* **code-index:** isolate fixture schedulers from the process plan ([#4672](https://github.com/ScriptedAlchemy/tracedecay/issues/4672)) ([816d874](https://github.com/ScriptedAlchemy/tracedecay/commit/816d8747c14c5b6b6be867c5475c743153ff5fb7))
* **daemon:** settle Work delivery before reusing connections ([#4663](https://github.com/ScriptedAlchemy/tracedecay/issues/4663)) ([e2488c5](https://github.com/ScriptedAlchemy/tracedecay/commit/e2488c528ec9a18a8303f06901a34ea27dfe7ed3))
* **mcp:** serve a retired request on the current owner ([#4678](https://github.com/ScriptedAlchemy/tracedecay/issues/4678)) ([6422e7c](https://github.com/ScriptedAlchemy/tracedecay/commit/6422e7c49b8c19f9ed2cd4fc32a2f10e243266f9))
* **sessions:** admit history on a retrying refresh worker ([#4668](https://github.com/ScriptedAlchemy/tracedecay/issues/4668)) ([5c29ae6](https://github.com/ScriptedAlchemy/tracedecay/commit/5c29ae66e0c6d570748960f739d5b77be8f48986))
* **sessions:** preserve terminal historical admission blockers ([#4674](https://github.com/ScriptedAlchemy/tracedecay/issues/4674)) ([756b0b2](https://github.com/ScriptedAlchemy/tracedecay/commit/756b0b2046be359eaeb2ca0156bc504af4b729d7))
* **tests:** release worker-plan CPU holders on unwind ([#4680](https://github.com/ScriptedAlchemy/tracedecay/issues/4680)) ([0c8b6ca](https://github.com/ScriptedAlchemy/tracedecay/commit/0c8b6ca7e75a5beb95f92bad57cf1caca0de6eb0))

## [1.0.0-beta.94](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.93...v1.0.0-beta.94) (2026-10-31)


### Bug Fixes

* **automation:** retain admitted job schedules per project ([#4634](https://github.com/ScriptedAlchemy/tracedecay/issues/4634)) ([d244ba7](https://github.com/ScriptedAlchemy/tracedecay/commit/d244ba7fa5196f076d424d665344ab160a032452))
* **bazel:** attach the CLI runfile only to suites that spawn it ([#4643](https://github.com/ScriptedAlchemy/tracedecay/issues/4643)) ([77ec09a](https://github.com/ScriptedAlchemy/tracedecay/commit/77ec09a964a4a9f2bb49f8f80395dae8ccc27415))
* **build:** declare daemon-control's private-fs dep for all targets ([c246a30](https://github.com/ScriptedAlchemy/tracedecay/commit/c246a3046b3a492e1032381ab33ac85d70c4759b))
* **build:** forward Rust toolchain strip and execution settings ([5c31de3](https://github.com/ScriptedAlchemy/tracedecay/commit/5c31de31d032667f8605a1b65d43e7047937471e))
* **build:** isolate Windows Rust action outputs ([c9b0f57](https://github.com/ScriptedAlchemy/tracedecay/commit/c9b0f57558c4c389c9a2c1d51b43bc569777cab2))
* **code-index:** keep a commit that lands mid-reconcile visible ([#4624](https://github.com/ScriptedAlchemy/tracedecay/issues/4624)) ([43d4b23](https://github.com/ScriptedAlchemy/tracedecay/commit/43d4b23399159c935ec399dbb5deccaf8a8c16f1))
* **code-index:** refresh dirty snapshot commit attribution ([#4655](https://github.com/ScriptedAlchemy/tracedecay/issues/4655)) ([ceb8511](https://github.com/ScriptedAlchemy/tracedecay/commit/ceb851128a37e9a913488521eb1f1c7f8a74e07a))
* **deps:** update dependency three to ^0.187.0 ([#4633](https://github.com/ScriptedAlchemy/tracedecay/issues/4633)) ([5f688b0](https://github.com/ScriptedAlchemy/tracedecay/commit/5f688b0902e64dcfabccc828d2a125c138367c3c))
* **global-db:** let a rollup claimant reclaim its own lease ([#4649](https://github.com/ScriptedAlchemy/tracedecay/issues/4649)) ([0dbcff7](https://github.com/ScriptedAlchemy/tracedecay/commit/0dbcff7c73ad5d2e533c178ed684a59af22d61b5))
* **hooks:** suppress intents still pending at the pass address ([#4619](https://github.com/ScriptedAlchemy/tracedecay/issues/4619)) ([674006e](https://github.com/ScriptedAlchemy/tracedecay/commit/674006ebec24d16b1fa127f9f00a5e2af64e1d07))
* **kimi:** only probe the endpoint kimi web announces ([#4648](https://github.com/ScriptedAlchemy/tracedecay/issues/4648)) ([c534b96](https://github.com/ScriptedAlchemy/tracedecay/commit/c534b966b79c3b6bd112295489535dfd9db8f079))
* **lcm:** settle temporal refresh before summary publication ([#4650](https://github.com/ScriptedAlchemy/tracedecay/issues/4650)) ([fac9748](https://github.com/ScriptedAlchemy/tracedecay/commit/fac97485ad2a405b34d138395827d048384dec90))
* **platform:** port native validation and runtime recovery fixes ([#4626](https://github.com/ScriptedAlchemy/tracedecay/issues/4626)) ([e0516f0](https://github.com/ScriptedAlchemy/tracedecay/commit/e0516f051f057dc36305e3233982061fc97cab81))
* **runtime-core:** open and evict stores off async workers ([#4617](https://github.com/ScriptedAlchemy/tracedecay/issues/4617)) ([cfe8c35](https://github.com/ScriptedAlchemy/tracedecay/commit/cfe8c3507c287b1f19339328944062ac3dcdca64))


### Performance Improvements

* **ci:** compress private fleet cache transfers ([#4641](https://github.com/ScriptedAlchemy/tracedecay/issues/4641)) ([9688ef4](https://github.com/ScriptedAlchemy/tracedecay/commit/9688ef477007e60841a3fb11a87bc0d8e469226f))

## [1.0.0-beta.93](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.92...v1.0.0-beta.93) (2026-10-29)


### Features

* **edits:** remove file undo and automatic restoration ([#4472](https://github.com/ScriptedAlchemy/tracedecay/issues/4472)) ([4098533](https://github.com/ScriptedAlchemy/tracedecay/commit/4098533106a89f5e5fe395622e13414314c5c671))
* **pr-context:** give agents a compact PR briefing ([bd61bfa](https://github.com/ScriptedAlchemy/tracedecay/commit/bd61bfaffd45434fe5ba9ef06919e1900f48220b))
* **pr-context:** give agents a compact PR briefing ([d3b2a18](https://github.com/ScriptedAlchemy/tracedecay/commit/d3b2a182fbffc2c58f36d0ff441c55f634a8ebff))
* **pr-context:** unify change context and exact source reads ([d73338c](https://github.com/ScriptedAlchemy/tracedecay/commit/d73338c7af8ea13c3b0e4bccb68a489c3a6f46cc))


### Bug Fixes

* **automation:** bound floating store identity normalization ([ce2154f](https://github.com/ScriptedAlchemy/tracedecay/commit/ce2154f788ae16eb16aef51d1ea7e36d3af0d0ad))
* **automation:** refuse incomplete stored job documents ([#4468](https://github.com/ScriptedAlchemy/tracedecay/issues/4468)) ([645131b](https://github.com/ScriptedAlchemy/tracedecay/commit/645131b5c338d7e50f02486d3015407017d0ce87))
* **automation:** retain stable task publication coordination ([bf96210](https://github.com/ScriptedAlchemy/tracedecay/commit/bf962101d773ed92dad400f9efaf8d742398b292))
* **automation:** retire the ineffective stale lock timeout ([7053308](https://github.com/ScriptedAlchemy/tracedecay/commit/705330897a2cfe72bb1a43013f5a0dec14d2431e))
* **automation:** unify fact proposal contracts ([ab14790](https://github.com/ScriptedAlchemy/tracedecay/commit/ab147907f407ea41b08d703508644810d47414cc))
* **bazel:** pass the workspace to owner_pkg ([a68d247](https://github.com/ScriptedAlchemy/tracedecay/commit/a68d2476e3fafd5b2a6618bc4f6301386d83a5d2))
* **bench:** tolerate processes exiting during procfs census ([6abb7aa](https://github.com/ScriptedAlchemy/tracedecay/commit/6abb7aab4e9e58133962da4dd7a5587babb2e344))
* **build:** rebase rules_rust patches onto 0.75.0 ([47647d8](https://github.com/ScriptedAlchemy/tracedecay/commit/47647d89cfa18c8bafc51b2a1e3bc1244d24e79d))
* **ci:** align receipt recovery and generated hook status ([0b95d4c](https://github.com/ScriptedAlchemy/tracedecay/commit/0b95d4c4e79f2ffc562d954f5a142387ed5fec1a))
* **ci:** bound Windows compiler concurrency ([fadecbd](https://github.com/ScriptedAlchemy/tracedecay/commit/fadecbd811625735291394e88f5fd25de9aa2eef))
* **ci:** bound Windows compiler concurrency ([91024a6](https://github.com/ScriptedAlchemy/tracedecay/commit/91024a64edf9d99d92cd879e5856f6e665d5eda2))
* **ci:** bound Windows compiler concurrency ([518ef74](https://github.com/ScriptedAlchemy/tracedecay/commit/518ef7431cf5649f38af9cdbb6b2760e962eb46f))
* **ci:** bound Windows compiler concurrency ([5455c4a](https://github.com/ScriptedAlchemy/tracedecay/commit/5455c4a6b89340e6babbd0cfa2cb17d03dacfabd))
* **ci:** preserve hosted DNS for fleet builds ([984cd87](https://github.com/ScriptedAlchemy/tracedecay/commit/984cd872e22dcdb36763b6a32f687bf75abfd394))
* **ci:** repair shared runtime and validation failures ([66f2a7b](https://github.com/ScriptedAlchemy/tracedecay/commit/66f2a7b37b057f43279f7ec4dfbc42e299dcbcb2))
* **ci:** restore broker refusals and preserve hosted DNS ([430d152](https://github.com/ScriptedAlchemy/tracedecay/commit/430d152ab9238196f1511f13e6f2e1348eabe010))
* **ci:** scope native concurrency to Windows ([099ed21](https://github.com/ScriptedAlchemy/tracedecay/commit/099ed215de20c7c752600b1767272836a07580d1))
* **ci:** scope native concurrency to Windows ([4ea8661](https://github.com/ScriptedAlchemy/tracedecay/commit/4ea866153115b89aee6bcefd6c7a8bf16a4bdc69))
* **ci:** scope native concurrency to Windows ([a736653](https://github.com/ScriptedAlchemy/tracedecay/commit/a736653be7f232f012def463bab183fa0251dc2f))
* **cli:** hold init --wait while the first generation is in flight ([#4494](https://github.com/ScriptedAlchemy/tracedecay/issues/4494)) ([722f7cc](https://github.com/ScriptedAlchemy/tracedecay/commit/722f7ccd83bc42b9cfe3a1dd722a44f97e08eeaa))
* **code-graph:** charge interactive catalog builds to resident memory ([#4563](https://github.com/ScriptedAlchemy/tracedecay/issues/4563)) ([2f16129](https://github.com/ScriptedAlchemy/tracedecay/commit/2f16129b5a9d529e796eacd8d18a93c738630c39))
* **code-graph:** pin segment reads within each publication pass ([c04194a](https://github.com/ScriptedAlchemy/tracedecay/commit/c04194aa5e46ef286853e55682b10ec872bd45eb))
* **code-graph:** pin segment reads within each publication pass ([4806c93](https://github.com/ScriptedAlchemy/tracedecay/commit/4806c934e322da2929d22343d83dff1c4de0ba56))
* **code-index:** bound cold builds and resume refused publication ([aef1060](https://github.com/ScriptedAlchemy/tracedecay/commit/aef1060d7bf7c0009ff6bc9e812344a5677b5406))
* **code-index:** bound cold construction and retain refused publication ([3e10b5f](https://github.com/ScriptedAlchemy/tracedecay/commit/3e10b5fbb0a5d49b59c7fbe7216e43c6f10b0a2d))
* **code-index:** keep a read-reseated graph across parks ([#4499](https://github.com/ScriptedAlchemy/tracedecay/issues/4499)) ([e9a3355](https://github.com/ScriptedAlchemy/tracedecay/commit/e9a3355fa1975ce46f3cd33b640622d92d0aac6d))
* **code-index:** key panic quarantine on input, not pass progress ([#4572](https://github.com/ScriptedAlchemy/tracedecay/issues/4572)) ([f3d8946](https://github.com/ScriptedAlchemy/tracedecay/commit/f3d8946cd340b12cfbb6753a5eea42bb9e005283))
* **code-index:** retry superseded publication fences ([dab12b4](https://github.com/ScriptedAlchemy/tracedecay/commit/dab12b408390013799b790a59687648699c6d0f7))
* **code-index:** stop a refused cold pass from waking its own retry ([3434b35](https://github.com/ScriptedAlchemy/tracedecay/commit/3434b35c871fc802b3fa4cf9d233e33382390f2c)), closes [#4505](https://github.com/ScriptedAlchemy/tracedecay/issues/4505)
* **config:** keep retired settings out of rollback revisions ([d6551e6](https://github.com/ScriptedAlchemy/tracedecay/commit/d6551e63893153fd726a440fa74c5837650d1396))
* **config:** retire unused sync controls ([d7faba8](https://github.com/ScriptedAlchemy/tracedecay/commit/d7faba8736a48cd708883218a3fe907342e84fd3))
* **cursor:** apply diagnostic caps after lane selection ([#4491](https://github.com/ScriptedAlchemy/tracedecay/issues/4491)) ([96994d0](https://github.com/ScriptedAlchemy/tracedecay/commit/96994d0587c659c98d7c9897ca6b23cd7dbe736a))
* **daemon:** return typed saturation refusals to tool clients ([daab4c6](https://github.com/ScriptedAlchemy/tracedecay/commit/daab4c692c741d3a3a1fd0b9aba8c3f53da518c1))
* **daemon:** return typed saturation refusals to tool clients ([b11dcaa](https://github.com/ScriptedAlchemy/tracedecay/commit/b11dcaae39111a6993bb9eb71baec51f93aaa315))
* **diagnostics:** fence superseded compiler publications ([fa7c69b](https://github.com/ScriptedAlchemy/tracedecay/commit/fa7c69bcff72cc52e0c0699be9f5bf6a87d9043c))
* **diagnostics:** integrate fencing with shared compiler admission ([5a46a14](https://github.com/ScriptedAlchemy/tracedecay/commit/5a46a14a738bdb9d8ab780f94105a474aa8f6cc9))
* **diagnostics:** reuse retained compiler status on reopen ([d6c5075](https://github.com/ScriptedAlchemy/tracedecay/commit/d6c5075f396b8a209d4d5ab8e42fb7365493292a))
* **evals:** pass the eval self-tests on native Windows ([430e447](https://github.com/ScriptedAlchemy/tracedecay/commit/430e4475095c52ad8b2b0c36821eef32819c9dc6))
* **evals:** pass the eval self-tests on native Windows ([c6129a6](https://github.com/ScriptedAlchemy/tracedecay/commit/c6129a628e15aac4a4ba3db46d35b67865b1db3b))
* **extension:** make bridge shutdown terminal ([#4486](https://github.com/ScriptedAlchemy/tracedecay/issues/4486)) ([9b8789c](https://github.com/ScriptedAlchemy/tracedecay/commit/9b8789c94cf9a2d527a680be1e6997f96c057bbb))
* **graph-db:** log drifting corruption verdicts at error level ([#4574](https://github.com/ScriptedAlchemy/tracedecay/issues/4574)) ([0d7c88d](https://github.com/ScriptedAlchemy/tracedecay/commit/0d7c88d0d32d8360c6a56b79b098d17baffa4111))
* **graph-db:** report and verify drifting corruption verdicts ([#4578](https://github.com/ScriptedAlchemy/tracedecay/issues/4578)) ([c696f28](https://github.com/ScriptedAlchemy/tracedecay/commit/c696f28ee1a00b3224de1c42ce474b46a6f6b9f9))
* **graph:** preserve import evidence in caller traversal ([#4509](https://github.com/ScriptedAlchemy/tracedecay/issues/4509)) ([6ed67ce](https://github.com/ScriptedAlchemy/tracedecay/commit/6ed67ce8fde9d45a89ad9a53e9d9982ae251d0e2))
* **graph:** resolve node ids before waiting on a released catalog ([#4498](https://github.com/ScriptedAlchemy/tracedecay/issues/4498)) ([ba7493d](https://github.com/ScriptedAlchemy/tracedecay/commit/ba7493d0744ea0fd42309286d6bda2c3164f3d8e))
* **health:** share SCC analysis and count cycle edges exactly ([#4466](https://github.com/ScriptedAlchemy/tracedecay/issues/4466)) ([69ece22](https://github.com/ScriptedAlchemy/tracedecay/commit/69ece22393a0d0039f7f79b79b5d1077d0761ff1))
* **hooks:** avoid HEAD resolution before hook admission ([72772d1](https://github.com/ScriptedAlchemy/tracedecay/commit/72772d128b85bcccbb8f91279672c5f3ca3a596f))
* **hooks:** report orchestrator-bound work as waiting, not failed ([407e798](https://github.com/ScriptedAlchemy/tracedecay/commit/407e798c9af39433bff80c23d0a1ba7c1a0a599f))
* **ingest:** bind convergence to canonical source evidence ([34f8eb2](https://github.com/ScriptedAlchemy/tracedecay/commit/34f8eb2485b65e3624eaf1db35fb5ef621b05ed8))
* **lcm:** retry timed-out summarizers without a binding change ([59243c2](https://github.com/ScriptedAlchemy/tracedecay/commit/59243c2207583a23d0f52b336529f4ec97c13d71))
* **lcm:** retry timed-out summarizers without a binding change ([5603495](https://github.com/ScriptedAlchemy/tracedecay/commit/56034958c1d9f913a73555e1ba5e731fe1ae4c83)), closes [#4522](https://github.com/ScriptedAlchemy/tracedecay/issues/4522)
* **lsp:** refuse expired semantic work before analyzer admission ([#4580](https://github.com/ScriptedAlchemy/tracedecay/issues/4580)) ([f993aac](https://github.com/ScriptedAlchemy/tracedecay/commit/f993aac6609539930d2f07a00e803bd1a863f099))
* **lsp:** retain admitted diagnostic snapshots for pull ([#4524](https://github.com/ScriptedAlchemy/tracedecay/issues/4524)) ([6658a90](https://github.com/ScriptedAlchemy/tracedecay/commit/6658a900c2719419a11f0af1c4e7b6aa9b8e5d65))
* **mcp:** deliver unleased refusals after core retirement ([31448c7](https://github.com/ScriptedAlchemy/tracedecay/commit/31448c7d81920498127e827b996fef8ebac79926))
* **mcp:** deliver unleased refusals after core retirement ([88bc76f](https://github.com/ScriptedAlchemy/tracedecay/commit/88bc76f7ebe655d3f8da9b24768718904a6c5368))
* **mcp:** deliver unleased refusals after core retirement ([55a5287](https://github.com/ScriptedAlchemy/tracedecay/commit/55a528794841aa769cfbbc6e743f7a55064b024d))
* **mcp:** keep tool descriptions free of runtime state ([d0f0b92](https://github.com/ScriptedAlchemy/tracedecay/commit/d0f0b92aa01d53c93da462e1c96a71ca8938c840))
* **pr-context:** degrade briefs without a graph and align tests ([8bca9d9](https://github.com/ScriptedAlchemy/tracedecay/commit/8bca9d97c25e8d79edeeab18cba5f4a4b04090fc))
* **pr-context:** preserve evidence and reduce follow-up work ([2f39a96](https://github.com/ScriptedAlchemy/tracedecay/commit/2f39a9605ac140068c6befd1bb1fa3bffb695af4))
* **pr-context:** preserve request controls and repair fixtures ([dda8b27](https://github.com/ScriptedAlchemy/tracedecay/commit/dda8b27f08ffa83a7f0c5935bdd499e16f7b96bc))
* **pr-context:** preserve verified review membership ([c1df1a9](https://github.com/ScriptedAlchemy/tracedecay/commit/c1df1a9b70ee61112c9a6dfbee7aa9906a5815af))
* **pr-context:** restore captured review author and skill report ([145bb37](https://github.com/ScriptedAlchemy/tracedecay/commit/145bb379c506a9d18911afca4b480f8e0906b7d9))
* **pr-context:** retain safe evidence across partial refreshes ([2779422](https://github.com/ScriptedAlchemy/tracedecay/commit/27794225d5ea3a37c4c1287c64cff84b11a350e7))
* **pr-context:** share retained collection rows in storage ([4906b11](https://github.com/ScriptedAlchemy/tracedecay/commit/4906b111b35762c69194ba4827206cec11c7a60a))
* **primitives:** refresh retained authority on configuration changes ([7f17d81](https://github.com/ScriptedAlchemy/tracedecay/commit/7f17d81ad1a2e580b5567a728a971b43172e21e3))
* **privacy:** protect YAML keys and BOM-prefixed documents ([d470812](https://github.com/ScriptedAlchemy/tracedecay/commit/d470812c251f7af735b918d3cf05a6d395454aac))
* **privacy:** redact flagged object keys in place ([60c4b85](https://github.com/ScriptedAlchemy/tracedecay/commit/60c4b854699060f6fa2dac77aacc2dcfa1dcdec1))
* **privacy:** redact flagged object keys in place ([#4515](https://github.com/ScriptedAlchemy/tracedecay/issues/4515)) ([95e49f5](https://github.com/ScriptedAlchemy/tracedecay/commit/95e49f571127750b4aea32b3fe889d20454dd6cc))
* **privacy:** stop treating compound identifiers as secrets ([36eedb3](https://github.com/ScriptedAlchemy/tracedecay/commit/36eedb3ee7cd127ad6f9106b201df47998e0a2e4))
* **privacy:** stop treating compound identifiers as secrets ([d869740](https://github.com/ScriptedAlchemy/tracedecay/commit/d869740986811ca92be4c51ab16c3cfdae53562d)), closes [#4451](https://github.com/ScriptedAlchemy/tracedecay/issues/4451)
* **privacy:** verify descendant and repeated key redaction ([08f86e7](https://github.com/ScriptedAlchemy/tracedecay/commit/08f86e73e6aa4b3a27c0c676d65f0c7186849adf))
* **runtime:** batch session skips and retain preparation writers ([#4495](https://github.com/ScriptedAlchemy/tracedecay/issues/4495)) ([fc598cb](https://github.com/ScriptedAlchemy/tracedecay/commit/fc598cba885191feb2b2d216e83834ea1b8c9de8))
* **sdk:** bound SSE frames and scan fragmented lines once ([#4501](https://github.com/ScriptedAlchemy/tracedecay/issues/4501)) ([1d7e794](https://github.com/ScriptedAlchemy/tracedecay/commit/1d7e794f0dea4498905564d3ad253548727383ee))
* **sdk:** own JSON response bodies through cancellation ([#4487](https://github.com/ScriptedAlchemy/tracedecay/issues/4487)) ([ef2809e](https://github.com/ScriptedAlchemy/tracedecay/commit/ef2809ec73e88e4f620a77130892256bd0a4a8b5))
* **sdk:** refuse enrolled remote redirects ([#4471](https://github.com/ScriptedAlchemy/tracedecay/issues/4471)) ([c9b1d4c](https://github.com/ScriptedAlchemy/tracedecay/commit/c9b1d4c690fcbccdd4cfbf3cafb189d0527fc9d7))
* **sdk:** regenerate waiting hook replay contracts ([8bb307d](https://github.com/ScriptedAlchemy/tracedecay/commit/8bb307dce8d2962a34df599564a8c91ca2ddfed7))
* **sdk:** separate delivered stream cursors from watermarks ([#4489](https://github.com/ScriptedAlchemy/tracedecay/issues/4489)) ([bd769d2](https://github.com/ScriptedAlchemy/tracedecay/commit/bd769d2b858015106a9dc1ef66744449755ab1b7))
* **session:** recheck summaries without replaying projection ([d7b7857](https://github.com/ScriptedAlchemy/tracedecay/commit/d7b7857a262a05730db6e25e579c7e23b6b55802))
* **session:** retain summary work after live projection ([dc524ef](https://github.com/ScriptedAlchemy/tracedecay/commit/dc524ef996bb8233020467f244e4f515afe12a44))
* **sessions:** avoid extent hashes for physical replacements ([6b6bbb4](https://github.com/ScriptedAlchemy/tracedecay/commit/6b6bbb4c0c2b7ee8551999751deae3b7fadfabe1))
* **sessions:** avoid extent hashes for physical replacements ([df031ec](https://github.com/ScriptedAlchemy/tracedecay/commit/df031ec5ac28d3a3f8c32d57c4f03212670dbbcf))
* **sessions:** back off history passes while retained ingest is Blocked ([#4573](https://github.com/ScriptedAlchemy/tracedecay/issues/4573)) ([96fe61b](https://github.com/ScriptedAlchemy/tracedecay/commit/96fe61bd57afb21d3f756b65fd463853cdd330bb))
* **sessions:** chain generations across transcript replacements ([4ec3ddc](https://github.com/ScriptedAlchemy/tracedecay/commit/4ec3ddc0fb8be0f2a181e6f0eaf2d26c5a5b819a))
* **sessions:** chain generations across transcript replacements ([3f0bb43](https://github.com/ScriptedAlchemy/tracedecay/commit/3f0bb43aa8ff7430aa58598e6759f6e4d29ad063))
* **sessions:** converge host ingest and hook redrive on hard failures ([#4567](https://github.com/ScriptedAlchemy/tracedecay/issues/4567)) ([cbaedba](https://github.com/ScriptedAlchemy/tracedecay/commit/cbaedbad31fd2d0061d2338a6a84bec883877adf))
* **sessions:** do not CAS a refusal memo over an unread row ([c2ad25b](https://github.com/ScriptedAlchemy/tracedecay/commit/c2ad25b06f1ef0770e4315eb672d4ff5121adc90))
* **sessions:** harden convergence memos from review ([bef10d6](https://github.com/ScriptedAlchemy/tracedecay/commit/bef10d6c7aeea402338d5575719f6e15f4e0b27a))
* **sessions:** keep Pi warning summaries across interrupted scans ([8edc48f](https://github.com/ScriptedAlchemy/tracedecay/commit/8edc48f5014d66e12585d44dade3f28d6ba6d6a5))
* **sessions:** measure catch-up backlog from source cursors ([#4497](https://github.com/ScriptedAlchemy/tracedecay/issues/4497)) ([f5078ee](https://github.com/ScriptedAlchemy/tracedecay/commit/f5078ee2c32111e3cc900921db02da8ddd40cd0b))
* **sessions:** mount detached checkouts' session retrieval ([#4496](https://github.com/ScriptedAlchemy/tracedecay/issues/4496)) ([10b5d95](https://github.com/ScriptedAlchemy/tracedecay/commit/10b5d958c87b4b15f8074767da559f544bbb3d8e))
* **sessions:** persist refusal memos and warn once per pass ([8e1dd04](https://github.com/ScriptedAlchemy/tracedecay/commit/8e1dd0401d0d547cde1432228cd8d3956dcc7e55))
* **sessions:** resolve Codex scope once, off the polling worker ([#4500](https://github.com/ScriptedAlchemy/tracedecay/issues/4500)) ([4ff7319](https://github.com/ScriptedAlchemy/tracedecay/commit/4ff7319eee248f77cc3f7e44716e7d91a724e202))
* **sessions:** resume only from durable refusal coverage ([a9e6e51](https://github.com/ScriptedAlchemy/tracedecay/commit/a9e6e5174b56afb3bd8a37cecc713d1b2d2ffe62))
* **sessions:** stop repeating permanent ingest and hook failures ([e83dd00](https://github.com/ScriptedAlchemy/tracedecay/commit/e83dd004ac584f250ff6bc0f016292101e3f0704))
* **sessions:** suppress unchanged Pi discovery summaries ([55b27f9](https://github.com/ScriptedAlchemy/tracedecay/commit/55b27f973e7aec40b4f75aef2f66656e12af7417))
* **sessions:** suppress unchanged Pi discovery summaries ([f7db15e](https://github.com/ScriptedAlchemy/tracedecay/commit/f7db15e98e5fa47c31f1da36f450bf2fe5f7150d))
* **source-edit:** honor destination import scope ([8fbd99a](https://github.com/ScriptedAlchemy/tracedecay/commit/8fbd99a248493c024bee23513cc69867c57f6552))
* **source-edit:** insert moved imports at Rust syntax boundaries ([#4516](https://github.com/ScriptedAlchemy/tracedecay/issues/4516)) ([df4ae5c](https://github.com/ScriptedAlchemy/tracedecay/commit/df4ae5c3392802d88d27c0fda92df87130f7db76))
* **source-edit:** match Rust dependency bindings through syntax ([26b8215](https://github.com/ScriptedAlchemy/tracedecay/commit/26b8215983c615405f1e912f9282534c36f24fe8))
* **source-edit:** place MoveSymbol imports at syntax boundaries ([ee534a9](https://github.com/ScriptedAlchemy/tracedecay/commit/ee534a9dccbe90e1e1de7f456d292aecef6e751c))
* **source-edit:** preserve concurrently created destinations ([#4504](https://github.com/ScriptedAlchemy/tracedecay/issues/4504)) ([5d1defa](https://github.com/ScriptedAlchemy/tracedecay/commit/5d1defae526c31db0a737e92b0c81760773bc366)), closes [#4415](https://github.com/ScriptedAlchemy/tracedecay/issues/4415)
* **source-edit:** preserve reexports when moving symbols ([#4493](https://github.com/ScriptedAlchemy/tracedecay/issues/4493)) ([0c9337f](https://github.com/ScriptedAlchemy/tracedecay/commit/0c9337f494f5c9ddabae100df9375e9804b15a2b))
* **source-edit:** reuse imports with inert lint attributes ([0b6e8b5](https://github.com/ScriptedAlchemy/tracedecay/commit/0b6e8b5e7f2ee2c444e84648244f166fd05f8ab3))
* **stack:** return shared preflight results directly ([393edb9](https://github.com/ScriptedAlchemy/tracedecay/commit/393edb94d23c19becee38f8849f01ede932759af))
* **stack:** return shared preflight results directly ([5917017](https://github.com/ScriptedAlchemy/tracedecay/commit/5917017eccd92e05cc104b4d1fc371b05607eec9))
* **status:** report resident memory no retained owner holds ([#4503](https://github.com/ScriptedAlchemy/tracedecay/issues/4503)) ([c75a45d](https://github.com/ScriptedAlchemy/tracedecay/commit/c75a45d73e0c9d1931e008cd0f2fed3184ba18b0))
* **status:** report why no GitHub source was observed ([#4492](https://github.com/ScriptedAlchemy/tracedecay/issues/4492)) ([9819426](https://github.com/ScriptedAlchemy/tracedecay/commit/981942674d91d158dde18d01702a8c68cf704c4a))
* **storage:** pin clone fixtures to their pushed branch ([9734680](https://github.com/ScriptedAlchemy/tracedecay/commit/97346807c085bcc570b70c09119c35786f01e3b0))
* **storage:** pin clone fixtures to their pushed branch ([d08dcb0](https://github.com/ScriptedAlchemy/tracedecay/commit/d08dcb0428e63bc54f16869305160bdb4e0a7454))
* **test:** complete daemon and HTTP fixture teardown ([58949d0](https://github.com/ScriptedAlchemy/tracedecay/commit/58949d0e94e0cb373b45358fa08cb89c732249ef))
* **test:** drain queued connections before HTTP observation stops ([29f8e25](https://github.com/ScriptedAlchemy/tracedecay/commit/29f8e251f44b8d519070187aec00997d0c6fc3c6))
* **test:** drain queued connections before HTTP observation stops ([790eeba](https://github.com/ScriptedAlchemy/tracedecay/commit/790eeba2bc4240f4f825172618a768a87f7082ad))
* **windows:** restore native build and runtime validation ([#4581](https://github.com/ScriptedAlchemy/tracedecay/issues/4581)) ([e19b169](https://github.com/ScriptedAlchemy/tracedecay/commit/e19b1695dcd4a5bddbcff3887f0444bff5e53340))
* **work:** fence retained configuration refreshes ([22182a8](https://github.com/ScriptedAlchemy/tracedecay/commit/22182a83d808093552a40d58d883c98fdab1e331))
* **work:** fence retained configuration refreshes ([999c46d](https://github.com/ScriptedAlchemy/tracedecay/commit/999c46d12fbd698ac3a4b386cad9eecb3eeb1425))
* **workflow:** remove stale artifact storage size cap ([7ba08c9](https://github.com/ScriptedAlchemy/tracedecay/commit/7ba08c95ccddfc1aae75771d8b85a59f386f2e47))
* **work:** refresh retained configuration on route reopen ([c1ca94e](https://github.com/ScriptedAlchemy/tracedecay/commit/c1ca94e5157425d9fdf77e70f71543acd66234df))
* **work:** refresh retained configuration on route reopen ([735f76e](https://github.com/ScriptedAlchemy/tracedecay/commit/735f76ebb9cd1d82bfd53fc96603587920ba76aa))


### Performance Improvements

* **code-graph:** reread only re-sealed segments when proving a seal ([#4523](https://github.com/ScriptedAlchemy/tracedecay/issues/4523)) ([a201387](https://github.com/ScriptedAlchemy/tracedecay/commit/a201387aab7d14c9c897913f5c4dd77afa202b05))
* **code-index:** compare an edit's same-named symbols as a set ([6451ced](https://github.com/ScriptedAlchemy/tracedecay/commit/6451ced555a4166d3586db50f81159e7c1c39d06))
* **code-index:** compare an edit's same-named symbols as a set ([8154ec7](https://github.com/ScriptedAlchemy/tracedecay/commit/8154ec7201c48f8cb86b6f4dff7222a19de2cb58)), closes [#4520](https://github.com/ScriptedAlchemy/tracedecay/issues/4520)
* **sessions:** reuse proven prefixes in the backlog measure ([f030505](https://github.com/ScriptedAlchemy/tracedecay/commit/f0305058967041b387d3bef12aecd22cf5c9ff04))


### Reverts

* **privacy:** restore entropy redaction for compound identifiers ([#4512](https://github.com/ScriptedAlchemy/tracedecay/issues/4512)) ([b0c2a1d](https://github.com/ScriptedAlchemy/tracedecay/commit/b0c2a1d0040b32d821b49c9ce44dec541fed030b))

## [1.0.0-beta.92](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.91...v1.0.0-beta.92) (2026-10-23)


### Features

* **dashboard:** restore the Loom spindle and canvas views ([#4480](https://github.com/ScriptedAlchemy/tracedecay/issues/4480)) ([098711c](https://github.com/ScriptedAlchemy/tracedecay/commit/098711c8ccb1585d11dbfc4d54fd5a6989aabf67))


### Bug Fixes

* **automation:** publish scheduler pause state atomically ([#4357](https://github.com/ScriptedAlchemy/tracedecay/issues/4357)) ([e72ff87](https://github.com/ScriptedAlchemy/tracedecay/commit/e72ff8786c5566e854a45e04ddd7c799da94056d))
* **ci:** run Hermes checks with their CLI and dependencies ([#4453](https://github.com/ScriptedAlchemy/tracedecay/issues/4453)) ([5414b23](https://github.com/ScriptedAlchemy/tracedecay/commit/5414b2384121eaf4e9a53de1f0a86f0614aa780a))
* **evals:** isolate daemon lifecycle and validate fact responses ([#4355](https://github.com/ScriptedAlchemy/tracedecay/issues/4355)) ([2a4aba8](https://github.com/ScriptedAlchemy/tracedecay/commit/2a4aba8ff869aefdc44be4fdadfe1c1be9e9e171))
* **runtime:** recover retired sources and preserve replay authority ([#4395](https://github.com/ScriptedAlchemy/tracedecay/issues/4395)) ([15f2d41](https://github.com/ScriptedAlchemy/tracedecay/commit/15f2d4142ffab0f749537d471f207da997c95ab3))
* **sessions:** recover writer authority and verify publication joins ([#4388](https://github.com/ScriptedAlchemy/tracedecay/issues/4388)) ([715f9a2](https://github.com/ScriptedAlchemy/tracedecay/commit/715f9a285a0909c85eae9db668a1f8ed182daebe))

## [1.0.0-beta.91](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.90...v1.0.0-beta.91) (2026-10-23)


### Bug Fixes

* **automation:** bound cron step expansion before addition ([#4460](https://github.com/ScriptedAlchemy/tracedecay/issues/4460)) ([ca677ea](https://github.com/ScriptedAlchemy/tracedecay/commit/ca677ea0308812b77960a1633a35016555814f88))
* **code-audit:** report missing TypeScript reachability evidence ([#4461](https://github.com/ScriptedAlchemy/tracedecay/issues/4461)) ([8700230](https://github.com/ScriptedAlchemy/tracedecay/commit/8700230e1555289ae062e2ffd853924af3367d19))
* **cursor:** keep workspace selector roots literal ([#4452](https://github.com/ScriptedAlchemy/tracedecay/issues/4452)) ([46a0af6](https://github.com/ScriptedAlchemy/tracedecay/commit/46a0af6a83966744420012352c5c8a6e7ae381b9))
* **deps:** update dependency vscode-languageclient to v11 ([#4459](https://github.com/ScriptedAlchemy/tracedecay/issues/4459)) ([d0d3d25](https://github.com/ScriptedAlchemy/tracedecay/commit/d0d3d2502226cd7ff45707bc190993aec4e37f4b))
* **extension:** validate and bound response handle reassembly ([#4463](https://github.com/ScriptedAlchemy/tracedecay/issues/4463)) ([5eb2114](https://github.com/ScriptedAlchemy/tracedecay/commit/5eb211422ed044342ab20407018ce4f8ba7a3dcf))
* **projection:** recover Codex rows parked by obsolete path collisions ([2d8a442](https://github.com/ScriptedAlchemy/tracedecay/commit/2d8a442e2537924b1724f883e91e0de6405c09ee))
* **runtime:** preserve daemon ownership and CLI boundaries ([5138115](https://github.com/ScriptedAlchemy/tracedecay/commit/51381152358e9e22e22e3e082225107c89640a3c))
* **session:** rediscover refreshes superseded by reset ([#4455](https://github.com/ScriptedAlchemy/tracedecay/issues/4455)) ([d7e9afe](https://github.com/ScriptedAlchemy/tracedecay/commit/d7e9afee0eed9f2a199aed2c4cf9ec930c620033))
* **sessions:** skip Codex replay a complete frontier covers ([27c61da](https://github.com/ScriptedAlchemy/tracedecay/commit/27c61da77cc7700e95c2985c04a9da86dd48d6d5))

## [1.0.0-beta.90](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.89...v1.0.0-beta.90) (2026-10-22)


### Features

* **evals:** add product task effectiveness comparisons ([fadca6a](https://github.com/ScriptedAlchemy/tracedecay/commit/fadca6aed0862459578c4888c4768cf1ee254d69))
* **sessions:** report history catch-up progress counters in status ([#4382](https://github.com/ScriptedAlchemy/tracedecay/issues/4382)) ([257bfd9](https://github.com/ScriptedAlchemy/tracedecay/commit/257bfd9401edfe61fc0c890d6dc3a0f5fe03ba5a))


### Bug Fixes

* **bazel:** declare the npm registry configuration ([4263894](https://github.com/ScriptedAlchemy/tracedecay/commit/42638945dfef36905b2a5f72b14373b8cf9ce5c2))
* **bazel:** revalidate outputs from the evicting fleet cache ([cd9fde2](https://github.com/ScriptedAlchemy/tracedecay/commit/cd9fde234ddd8e24b0b0e84702c18dbb25129e43))
* **bazel:** share frontend sources and emit native test reports ([#4389](https://github.com/ScriptedAlchemy/tracedecay/issues/4389)) ([28aa792](https://github.com/ScriptedAlchemy/tracedecay/commit/28aa7923c425f77b75f2db6ff0d79b8b2e97f4c5))
* **build:** prepare and verify gzip in the cached asset action ([23eb499](https://github.com/ScriptedAlchemy/tracedecay/commit/23eb4996961a5e0afa6cd47e2ebf277cba157db9))
* **ci:** keep Rust compilation on remote Bazel workers ([94aef70](https://github.com/ScriptedAlchemy/tracedecay/commit/94aef702cca04ae7d0da6bf176cac8b2ee41aa4c))
* **code-index:** key Ruby cross-file resolution by caller ([78f3aea](https://github.com/ScriptedAlchemy/tracedecay/commit/78f3aea77ad412633c5deda3878572cb5cf0febb))
* **code-index:** key Ruby cross-file resolution by caller ([41001c3](https://github.com/ScriptedAlchemy/tracedecay/commit/41001c36f1eecdebb5d0808db767e0bb6e672ee3)), closes [#4227](https://github.com/ScriptedAlchemy/tracedecay/issues/4227)
* **codex:** give each revert rollout its own observation source ([760f9d0](https://github.com/ScriptedAlchemy/tracedecay/commit/760f9d0a9b7483216dc6518426ac4463558077c3))
* **codex:** give each revert rollout its own observation source ([ad4afac](https://github.com/ScriptedAlchemy/tracedecay/commit/ad4afac213c3212fbc92de3816cc9783bb20035c))
* **codex:** let both rollouts of a thread own one record ([4181cc3](https://github.com/ScriptedAlchemy/tracedecay/commit/4181cc3d269a313f223ee0fc8cc68add52b79cc4))
* **codex:** re-offer rollouts after the source reading changes ([bc4d972](https://github.com/ScriptedAlchemy/tracedecay/commit/bc4d972958237515e4a5c305e9e8aa3f8a75b73c))
* **daemon:** join warming opens before identity resolution ([6c5870b](https://github.com/ScriptedAlchemy/tracedecay/commit/6c5870b1d2b1a9b0dc28648f3c8aebf4146af7df))
* **dashboard:** keep Cortex frames bound to current scene and painter ([b528c67](https://github.com/ScriptedAlchemy/tracedecay/commit/b528c6723ae050704b3997e1cb9fd3005cab4ac8))
* **evals:** preserve selected inputs and resource costs ([1b29a6d](https://github.com/ScriptedAlchemy/tracedecay/commit/1b29a6d01a031f970da639608ecb866b903cd1e2))
* **evals:** require shipping artifact for baseline ([ed45e8f](https://github.com/ScriptedAlchemy/tracedecay/commit/ed45e8f77350f3b5c4abc14421f2431eabd5f950))
* **evals:** verify outcomes and equalize edit capabilities ([b7a633f](https://github.com/ScriptedAlchemy/tracedecay/commit/b7a633fcf480655964fa778a0cf62acdfbc752bc))
* **global-db:** skip retention-released Codex alias owners ([#4379](https://github.com/ScriptedAlchemy/tracedecay/issues/4379)) ([03433c2](https://github.com/ScriptedAlchemy/tracedecay/commit/03433c23967e074e8fdb99f41df4d00ec6e467c4))
* **hooks:** expose exact durable edit admission receipts ([d143d0e](https://github.com/ScriptedAlchemy/tracedecay/commit/d143d0e68d9f96c8a754e2fe229ce28b49faffef))
* **hooks:** keep edit filenames out of admission logs ([8da41a3](https://github.com/ScriptedAlchemy/tracedecay/commit/8da41a389be0336a73a0ad995792b7641796e43e))
* **lsp:** carry deadlines and diagnostic coverage ([a5f154c](https://github.com/ScriptedAlchemy/tracedecay/commit/a5f154c782845ea23fcfeb1c6cb67e7f401e0cab))
* **lsp:** classify analyzer JSON-RPC envelopes ([b4be775](https://github.com/ScriptedAlchemy/tracedecay/commit/b4be775293d21a4301d83d1be2184cb80c1f64d1))
* **lsp:** complete refresh and cancellation delivery ([323ecf7](https://github.com/ScriptedAlchemy/tracedecay/commit/323ecf7f61cf6d3e4247573a1b2e8e2ca8453439))
* **lsp:** discard abandoned startup failures ([b66f79a](https://github.com/ScriptedAlchemy/tracedecay/commit/b66f79a0abcf10578402abf453dd7f470fa5cd70))
* **lsp:** drive analyzer deadlines with native timers ([be36a45](https://github.com/ScriptedAlchemy/tracedecay/commit/be36a456509b8fe5fe739c783c8fb14ef47ea664))
* **lsp:** initialize diagnostic root coverage ([c8cf37c](https://github.com/ScriptedAlchemy/tracedecay/commit/c8cf37ce81bd479420ac1bc95a59072d389098c2))
* **lsp:** make semantic operations drop-safe and preserve coverage ([d1e7cc7](https://github.com/ScriptedAlchemy/tracedecay/commit/d1e7cc73a2fc82f775ae8a7bed6f6271d2af04e5))
* **lsp:** make semantic registrations drop-safe ([af2f8ba](https://github.com/ScriptedAlchemy/tracedecay/commit/af2f8ba716aa5d5d7c0162dc9a50857c9647f895))
* **lsp:** preserve overlay and workspace request lifecycles ([bda4bd8](https://github.com/ScriptedAlchemy/tracedecay/commit/bda4bd8c262006360ea73d48c60766923a0ed293))
* **lsp:** preserve overlays and expose diagnostic coverage ([b1a661d](https://github.com/ScriptedAlchemy/tracedecay/commit/b1a661d72e7e3a37f27a9aa7d49f30699f27c982))
* **lsp:** retain analyzer ownership across adapters ([41fd0fb](https://github.com/ScriptedAlchemy/tracedecay/commit/41fd0fba4447a8e734a15854b39cb096f77f692e))
* **lsp:** retain analyzer startup settlement ([6265152](https://github.com/ScriptedAlchemy/tracedecay/commit/6265152d7a6814d9c84e30b7c168673db515deb9))
* **lsp:** retire completed startup when its caller is cancelled ([9b45abb](https://github.com/ScriptedAlchemy/tracedecay/commit/9b45abb1a120d018148dd2b685b81497a26cf802))
* **lsp:** retire EOF-closed semantic transports ([1ec59c5](https://github.com/ScriptedAlchemy/tracedecay/commit/1ec59c5f87cd8f0c445e21f77838bc29feb02b44))
* **lsp:** use diagnostic assertions for empty responses ([2c79eea](https://github.com/ScriptedAlchemy/tracedecay/commit/2c79eeaa3eb6c70e113de02559cb639ab32d988c))
* **mcp:** coalesce reads across request identities ([98f4c72](https://github.com/ScriptedAlchemy/tracedecay/commit/98f4c720e057bffa742f20680da20773a8b031db))
* **mcp:** coalesce reads across requests and update Lucide ([c11c82f](https://github.com/ScriptedAlchemy/tracedecay/commit/c11c82faa8f7a6b7a3ca24b97ed38c1e2f1f938e))
* **mcp:** preserve deadline cause across worker cancellation ([#4383](https://github.com/ScriptedAlchemy/tracedecay/issues/4383)) ([1a6ad4d](https://github.com/ScriptedAlchemy/tracedecay/commit/1a6ad4d7b5fa856e7f462f1a0b1d84c2378ba254))
* **mcp:** preserve per-call cancellation outside graph reads ([5931062](https://github.com/ScriptedAlchemy/tracedecay/commit/5931062d31064f668909e8bf799993d840c8ca28))
* **mcp:** preserve per-call effects and refusal identity ([39a62c8](https://github.com/ScriptedAlchemy/tracedecay/commit/39a62c8ae3dd25a1d5c525b9575d1a884410f20b))
* **mcp:** remove needless borrow in refusal identity test ([750ec60](https://github.com/ScriptedAlchemy/tracedecay/commit/750ec60590458f7da535eb3b472345a8e17b65d9))
* **memory:** size admission atomically and preserve blocked progress ([a7ef027](https://github.com/ScriptedAlchemy/tracedecay/commit/a7ef027b9a44185bbd240f83cb7691a5da831baf))
* **memory:** size admission atomically and preserve blocked progress ([185991e](https://github.com/ScriptedAlchemy/tracedecay/commit/185991ea08051a7467361292f30b42e0bc843550))
* **memory:** size and charge text builds in one admission ([#4393](https://github.com/ScriptedAlchemy/tracedecay/issues/4393)) ([1bf9f08](https://github.com/ScriptedAlchemy/tracedecay/commit/1bf9f0819465b2720241b20057510ff01dfa633a))
* **release:** parse npm 12 pack metadata with Node 26.12.1 ([874ca43](https://github.com/ScriptedAlchemy/tracedecay/commit/874ca4334e6c42c69855b634c51ad93694e18e98))
* **session-temporal:** refuse refresh superseded by a session reset ([dfe8edc](https://github.com/ScriptedAlchemy/tracedecay/commit/dfe8edca104726a08ec2f39ac9b9e35a5de595b5))
* **session-temporal:** refuse refresh superseded by a session reset ([5fee01e](https://github.com/ScriptedAlchemy/tracedecay/commit/5fee01e6f64b5264196347c789b2c6595fee82fe)), closes [#4373](https://github.com/ScriptedAlchemy/tracedecay/issues/4373)
* **settings:** clarify uncertain save outcomes ([6a898e9](https://github.com/ScriptedAlchemy/tracedecay/commit/6a898e98b5ba2038e85f1c4fb812159e1b08938f))
* **settings:** publish automation with its project revision ([89b7816](https://github.com/ScriptedAlchemy/tracedecay/commit/89b7816797969fd950b5ed8536a4f5ac30ea4fd5))
* **settings:** reload current authority before clearing conflicts ([9f8e9fb](https://github.com/ScriptedAlchemy/tracedecay/commit/9f8e9fba19db8fd73d467ad3e97c254cdb38b127))
* **settings:** retain independent drafts across scoped saves ([ac00257](https://github.com/ScriptedAlchemy/tracedecay/commit/ac00257a75c247fb08ac6f8d44929f8b3ad43573))
* **storage:** bound checkpoints and verify changed journal history ([2194660](https://github.com/ScriptedAlchemy/tracedecay/commit/2194660eb6ff0998133fb15bfbc7f98c28197973))
* **work:** page journal reads and checkpoint graph appends ([5d3d249](https://github.com/ScriptedAlchemy/tracedecay/commit/5d3d24977a3d1f93171d958c962ab40f0aca53bc))
* **work:** paginate journal reads and graph appends ([2481f59](https://github.com/ScriptedAlchemy/tracedecay/commit/2481f59c96f1d03501a13f0597769b83df0aaa39))


### Performance Improvements

* **build:** prepare dashboard gzip in the cached asset action ([abfa5d1](https://github.com/ScriptedAlchemy/tracedecay/commit/abfa5d1900baac31862354522ce8aa17fcbd7bed))
* **build:** reuse prepared dashboard gzip assets ([5081b06](https://github.com/ScriptedAlchemy/tracedecay/commit/5081b06fcf2e0df4cab78b610260459a55580340))

## [1.0.0-beta.89](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.88...v1.0.0-beta.89) (2026-10-19)


### Features

* **context-scout:** daemon-owned intent suggestions over a decision engine ([#4121](https://github.com/ScriptedAlchemy/tracedecay/issues/4121)) ([ada5a81](https://github.com/ScriptedAlchemy/tracedecay/commit/ada5a813397145775b9ae87f954d4d5a1abfeac6))
* **daemon:** exit as profile_lost when the profile is deleted ([31b7898](https://github.com/ScriptedAlchemy/tracedecay/commit/31b78983a349e7059f1fb1c46880fe1f5b850ef3))
* **global-db:** add RegisteredGlobalDb::transact job transactions ([ab54b69](https://github.com/ScriptedAlchemy/tracedecay/commit/ab54b69c80f6b067228538b382fe93977e449fc1))
* **global-db:** add transact_or and JobExit for job bodies ([642433a](https://github.com/ScriptedAlchemy/tracedecay/commit/642433a8b82980322c3845c4d3e2b354d9380d25))
* **storage:** adopt a second clone through repository anchors ([f76fcd1](https://github.com/ScriptedAlchemy/tracedecay/commit/f76fcd197fa37354bd7aafc4e3a100021bfe7d33))
* **storage:** authorize every checkout of a project ([2d58997](https://github.com/ScriptedAlchemy/tracedecay/commit/2d589975b5d044900cec91aa80db33cbf4232d03))
* **storage:** close a store whose file is unlinked under it ([d806cc4](https://github.com/ScriptedAlchemy/tracedecay/commit/d806cc41913d814c0d25fde690c835db30223d38))
* **storage:** close unlinked stores and exit on ProfileLost (step 7b) ([42a3c46](https://github.com/ScriptedAlchemy/tracedecay/commit/42a3c463568ee223ecedc084055eb6cd65954a52))
* **storage:** repository identity across clones (step 8a) ([8b58f7f](https://github.com/ScriptedAlchemy/tracedecay/commit/8b58f7f9e270713a40c8a068dc7b0e23d2f85c60))
* **storage:** run runtime-core writes as WriteTx jobs ([9cb89f2](https://github.com/ScriptedAlchemy/tracedecay/commit/9cb89f22f427a49b8d2ef596ba0a6708c7766215))


### Bug Fixes

* address audit correctness and resource bounds ([#4231](https://github.com/ScriptedAlchemy/tracedecay/issues/4231)) ([35e5ae4](https://github.com/ScriptedAlchemy/tracedecay/commit/35e5ae44e7977165f46ce1c191634377752dee90))
* **api:** derive cancellation policy from executable bindings ([205c83a](https://github.com/ScriptedAlchemy/tracedecay/commit/205c83a97f5d73569467fed4a6284fdbe766ecc3))
* **api:** derive cancellation policy from executable bindings ([8d0df8b](https://github.com/ScriptedAlchemy/tracedecay/commit/8d0df8b5618b1e454c50ae11894212e65cab8711))
* **bazel:** copy writable fixtures and honor test filters ([55860f5](https://github.com/ScriptedAlchemy/tracedecay/commit/55860f533bc2e3bc3abff31622567290c90bbc4c))
* **bazel:** normalize npm extraction traversal permissions ([cc6c2c1](https://github.com/ScriptedAlchemy/tracedecay/commit/cc6c2c127b61c17280332cd090b7817e1b1cf6df))
* **bazel:** preserve isolated test resource defaults ([a59066c](https://github.com/ScriptedAlchemy/tracedecay/commit/a59066c309d625d4318f873c73207b00374a3827))
* **bazel:** read arborium grammar manifest dir at build-script run time ([9161511](https://github.com/ScriptedAlchemy/tracedecay/commit/9161511068b037638344639acb5dcb9b91ab2d4a))
* **bazel:** retain benchmark output from remote tests ([0e4de45](https://github.com/ScriptedAlchemy/tracedecay/commit/0e4de45939c3e03d88077c0c174eee68c6e03f98))
* **build:** share dashboard source copies across consumers ([1787f22](https://github.com/ScriptedAlchemy/tracedecay/commit/1787f22fe9f456e44fce73d4d17f6fd9207ad874))
* **build:** share dashboard source copies across consumers ([e3df8d5](https://github.com/ScriptedAlchemy/tracedecay/commit/e3df8d593669583972e86b41e0cdc67079fdef5a))
* **ci:** expose packaged LSP smoke imports to Bazel ([ee650a8](https://github.com/ScriptedAlchemy/tracedecay/commit/ee650a8c6b1955731d26beb8e7e8d8449694d5a9))
* **ci:** integrate baseline repairs into hook replay ([d318f40](https://github.com/ScriptedAlchemy/tracedecay/commit/d318f4061aa95c7b51b78ad33e1ba61999b8afb1))
* **ci:** preserve current hook recovery during baseline integration ([dd9a1b2](https://github.com/ScriptedAlchemy/tracedecay/commit/dd9a1b23ed8984db731b0b0ba289b45dbecc9ad7))
* **ci:** preserve release dispatch and checkout invariants ([57892b9](https://github.com/ScriptedAlchemy/tracedecay/commit/57892b99bf18f0188f70ab00cbd168117b281f76))
* **ci:** resolve export paths in the runner steps ([f5e226e](https://github.com/ScriptedAlchemy/tracedecay/commit/f5e226e8d84c05880ab3386a097a574be3cb4dfc))
* **cli:** read glibc counters through mallinfo on the 2.31 baseline ([73e6ccf](https://github.com/ScriptedAlchemy/tracedecay/commit/73e6ccfd20d682b82ad4d49752bddccb3490a08b))
* **code-index:** end a seat wait once a pass settles after the re-park ([647705e](https://github.com/ScriptedAlchemy/tracedecay/commit/647705e4a36d5463991e470c618a99c2e0c9fafa))
* **code-index:** end a seat wait once a pass settles after the re-park ([95a56e5](https://github.com/ScriptedAlchemy/tracedecay/commit/95a56e57853b849c94b44837f9049ba9d16f5331)), closes [#4238](https://github.com/ScriptedAlchemy/tracedecay/issues/4238)
* **code-index:** end a worker whose shutdown permit was drained ([c9def11](https://github.com/ScriptedAlchemy/tracedecay/commit/c9def11ba898986549755be1909fb24d8874c26a))
* **code-index:** end a worker whose shutdown permit was drained ([ea7f7ee](https://github.com/ScriptedAlchemy/tracedecay/commit/ea7f7eeaed882e10037fbedec6b3efadfa0550e0))
* **code-index:** seal the last capture attempt past a newer epoch ([2625038](https://github.com/ScriptedAlchemy/tracedecay/commit/2625038df4878aab7c7b06480538578a5ea09a88))
* **code-index:** seal the last capture attempt past a newer epoch ([cd9bfc1](https://github.com/ScriptedAlchemy/tracedecay/commit/cd9bfc10021023830f2098f72cf1e6c7b264078f)), closes [#4238](https://github.com/ScriptedAlchemy/tracedecay/issues/4238)
* **code-index:** stamp a proof with the epoch it began under ([c7c6e9e](https://github.com/ScriptedAlchemy/tracedecay/commit/c7c6e9e1e500359969e9e94e207e1313a6e683e5))
* **code-index:** stamp a proof with the epoch it began under ([ddd51c1](https://github.com/ScriptedAlchemy/tracedecay/commit/ddd51c19a3ee929b8cca77a17b6ea5a15a080a81)), closes [#4238](https://github.com/ScriptedAlchemy/tracedecay/issues/4238)
* **daemon-service:** bound provider output drain by attempt lifecycle ([0b0e012](https://github.com/ScriptedAlchemy/tracedecay/commit/0b0e012049ac20b4d7d3de0c7a2e25d7a908c842))
* **daemon-service:** bound provider output drain by attempt lifecycle ([7427f7f](https://github.com/ScriptedAlchemy/tracedecay/commit/7427f7f067b429427c4f958492b85d7af0519ced))
* **daemon-service:** drop the unused axum Response import ([07ee41d](https://github.com/ScriptedAlchemy/tracedecay/commit/07ee41dbd2fec1d361c6975fce061702bd7274bc))
* **daemon:** bound producer shutdown by the caller's phase deadline ([f20e92b](https://github.com/ScriptedAlchemy/tracedecay/commit/f20e92b8285304b3fcc77e4f3bc5232c36742ec3))
* **daemon:** bound producer shutdown by the caller's phase deadline ([15e46cc](https://github.com/ScriptedAlchemy/tracedecay/commit/15e46cca6e9caf64fb8f93455d77ab6f91f23e23)), closes [#4175](https://github.com/ScriptedAlchemy/tracedecay/issues/4175)
* **daemon:** build the HTTP application router on the blocking pool ([1e2e49e](https://github.com/ScriptedAlchemy/tracedecay/commit/1e2e49e1459ea80779a94d0ab5dc1c466fd65fce))
* **daemon:** capacity release waits out maintenance store clients ([f4f9f91](https://github.com/ScriptedAlchemy/tracedecay/commit/f4f9f913a943e410e4e2c2e5ee183f892f83f9ee))
* **daemon:** capacity release waits out maintenance store clients ([f78741e](https://github.com/ScriptedAlchemy/tracedecay/commit/f78741efedf2ee278e18764cadf1938a0e5a933f)), closes [#4175](https://github.com/ScriptedAlchemy/tracedecay/issues/4175)
* **daemon:** exit non-zero on profile_lost so launchd restarts ([e78ee42](https://github.com/ScriptedAlchemy/tracedecay/commit/e78ee42eb3ccadae7a38c0e1503665cccedc5d0d))
* **daemon:** join composition rollback before returning errors ([ee7f675](https://github.com/ScriptedAlchemy/tracedecay/commit/ee7f6755e0003784433bbbfa6b2f86b626b9e37f))
* **daemon:** list mounted graphs without leasing project servers ([5cff32d](https://github.com/ScriptedAlchemy/tracedecay/commit/5cff32d06c3c36843ae9f8aa0517e7afda9e7515))
* **daemon:** list mounted graphs without leasing project servers ([ee96ca8](https://github.com/ScriptedAlchemy/tracedecay/commit/ee96ca8eea92de717b954f28c026ee7a6fe45dfe)), closes [#4175](https://github.com/ScriptedAlchemy/tracedecay/issues/4175)
* **daemon:** log the profile root on profile_lost ([3b71446](https://github.com/ScriptedAlchemy/tracedecay/commit/3b71446d84322392e5941d91888218e0f9ca4fe5))
* **dashboard:** authenticate by request header, not a shared cookie ([c43d6d6](https://github.com/ScriptedAlchemy/tracedecay/commit/c43d6d679153aad5847380b571823be4ef1986a4))
* **dashboard:** authenticate by request header, not a shared cookie ([8bffd6b](https://github.com/ScriptedAlchemy/tracedecay/commit/8bffd6b988ea08af7e2164d62987d5d7dfd5f4fb))
* **dashboard:** cancel scoped reads and share JSON transport ([eddfcb6](https://github.com/ScriptedAlchemy/tracedecay/commit/eddfcb65d770d5f115d0fb55fdc7a74493d8a72a))
* **dashboard:** decode canonical settings settlements ([4517217](https://github.com/ScriptedAlchemy/tracedecay/commit/451721797b8ae53bc539072fc19994df9cb66d34))
* **dashboard:** generate settings PATCH contracts ([7ad21f2](https://github.com/ScriptedAlchemy/tracedecay/commit/7ad21f2c390742dd282a102fe6f2b4e63b2fa0fd))
* **dashboard:** preserve concealed curator refusals ([c7e636d](https://github.com/ScriptedAlchemy/tracedecay/commit/c7e636dcb5b445fffd0ad72cc1ff98ea24248aa6))
* **dashboard:** run the Cortex relief layout in a worker ([064973d](https://github.com/ScriptedAlchemy/tracedecay/commit/064973de6e32bb2f31475d65bac9d184094fa470))
* **dashboard:** run the Cortex relief layout in a worker ([c4ea34d](https://github.com/ScriptedAlchemy/tracedecay/commit/c4ea34d153674b523adc1eb6ef97de0fe05fc659))
* **dashboard:** share JSON transport and cancel structure reads ([0390978](https://github.com/ScriptedAlchemy/tracedecay/commit/03909787d1175ea2954a32ccf32c0276e8d40b53)), closes [#4213](https://github.com/ScriptedAlchemy/tracedecay/issues/4213)
* **dashboard:** verify curation fixtures through Bazel ([3f0ef62](https://github.com/ScriptedAlchemy/tracedecay/commit/3f0ef62feb13395e5ace868067a537f335618389))
* **db:** deduplicate hook-route analytics with indexed lookup ([87c29d0](https://github.com/ScriptedAlchemy/tracedecay/commit/87c29d0bde0b7ccabd1b89468616418dc6fa3a68))
* drop unused mut and Debug-free parse assertion ([b9475c6](https://github.com/ScriptedAlchemy/tracedecay/commit/b9475c69c5428a2f19f1c94b7b4056430c9692db))
* **evals:** enforce exact-run evidence and failure reporting ([b553ad0](https://github.com/ScriptedAlchemy/tracedecay/commit/b553ad0e9b410faafdd662e81bc81af22d4a4f32)), closes [#4204](https://github.com/ScriptedAlchemy/tracedecay/issues/4204)
* **evals:** honor consent and platform executable paths ([64e8b5e](https://github.com/ScriptedAlchemy/tracedecay/commit/64e8b5e8c2c16be5dfad0ac16fd620e5f9f0d800))
* **evals:** score only exact-run transcripts and preserve agent failures ([82ec8fd](https://github.com/ScriptedAlchemy/tracedecay/commit/82ec8fd92bb530d00acecabad3e1e408c83d5e3d))
* **evals:** separate verified outcomes from adoption scoring ([7563b5e](https://github.com/ScriptedAlchemy/tracedecay/commit/7563b5e3d5d565273b4caa416301d45eb6c2703e))
* **evals:** separate verified outcomes from adoption scoring ([d82d527](https://github.com/ScriptedAlchemy/tracedecay/commit/d82d527d10c428ff6c31a88e0b215657526f766a))
* **graph:** import typed read errors for dashboard responses ([5388ad9](https://github.com/ScriptedAlchemy/tracedecay/commit/5388ad9adec9924898e1dced85c7ef7946732894))
* **graph:** preserve unavailable evidence refusals ([cb0dc07](https://github.com/ScriptedAlchemy/tracedecay/commit/cb0dc079c0a3f924673d1e4c12b54ea5243613ef))
* **hooks:** admit cold file edits before full project open ([8c8b308](https://github.com/ScriptedAlchemy/tracedecay/commit/8c8b3085c5ade5f69c219a72ea33a915ee12c532))
* **hooks:** allow replay after branch label changes in same checkout ([a5896ff](https://github.com/ScriptedAlchemy/tracedecay/commit/a5896ffa660306618dc55fd6e3eb70a94c27815a))
* **hooks:** combine current intent recovery with baseline repairs ([acb1575](https://github.com/ScriptedAlchemy/tracedecay/commit/acb1575f988431dd8cb7fa6067c6cdbe68fad744))
* **hooks:** fence replay across ledger and spool ([bfb9aba](https://github.com/ScriptedAlchemy/tracedecay/commit/bfb9aba2adca02b9bdf7ea90183e2265c3bd4fcc))
* **hooks:** fence source currency until routed edits reach indexing ([68306ef](https://github.com/ScriptedAlchemy/tracedecay/commit/68306ef03a20e3787106e7d37f14f9eddfb8eb93))
* **hooks:** guard known-session replay and test per-edit lifecycle ([976c957](https://github.com/ScriptedAlchemy/tracedecay/commit/976c9572d0d9dd7c753ba6da0cfd2ca5794746dd))
* **hooks:** honor lifecycle gating during ledger replay ([be6a6e2](https://github.com/ScriptedAlchemy/tracedecay/commit/be6a6e2c0d93391891eca6da6ab027bf5d381f98))
* **hooks:** keep reads available through broker recovery ([cbcb484](https://github.com/ScriptedAlchemy/tracedecay/commit/cbcb484476cd56f7ec27c43ba807647b6f80df1a))
* **hooks:** preserve lifecycle debt and immutable replay order ([1b6f500](https://github.com/ScriptedAlchemy/tracedecay/commit/1b6f500920763af34ba9c1abeef667eaadb05adb))
* **hooks:** preserve lifecycle evidence during replay ([f8c42c6](https://github.com/ScriptedAlchemy/tracedecay/commit/f8c42c65183863527634af93a133b5f0baf2a548))
* **hooks:** preserve ordered replay lifecycle evidence ([5a5cb74](https://github.com/ScriptedAlchemy/tracedecay/commit/5a5cb748b52f81756c872cc12ee5d156988f0c2f))
* **hooks:** preserve peer baseline integration ([26e7e43](https://github.com/ScriptedAlchemy/tracedecay/commit/26e7e43c24c49a3c96cab2fb1065e401c974f11b))
* **hooks:** preserve peer broker recovery regression ([c8ce4d8](https://github.com/ScriptedAlchemy/tracedecay/commit/c8ce4d8b18ffa3a5f635e332e1e26c81d717db54))
* **hooks:** reconcile durable routes and observe queued edits ([d33a128](https://github.com/ScriptedAlchemy/tracedecay/commit/d33a12867bd2175b61210e0d721a07b97e56a060))
* **hooks:** reconcile intent duplicates after host claims ([206248d](https://github.com/ScriptedAlchemy/tracedecay/commit/206248d27d1c9685ec0cabe5248e5225f4a206e8))
* **hooks:** recover committed intent before claim mounting ([e9e7aa1](https://github.com/ScriptedAlchemy/tracedecay/commit/e9e7aa188db2244cdb48c7adbf2354aa06f1b42c))
* **hooks:** recover intent delivery after completed replay ([4b0e015](https://github.com/ScriptedAlchemy/tracedecay/commit/4b0e015c63a550551d09d6dfc46d51e27c86df44))
* **hooks:** recover intent delivery while feedback is pending ([b721f91](https://github.com/ScriptedAlchemy/tracedecay/commit/b721f91dfb9f350fb2d892ddb3adc2baf8b74825))
* **hooks:** require event-specific spool evidence before ledger replay ([98609ed](https://github.com/ScriptedAlchemy/tracedecay/commit/98609ed28ca660812dfd4f69288bec95211a1fa5))
* **hooks:** retain intent boundary work through replay ([b88ffd4](https://github.com/ScriptedAlchemy/tracedecay/commit/b88ffd47390cc38f11c68d44d509fa61cf896b0d))
* **hooks:** retain read availability when admission spool fails ([97d4a71](https://github.com/ScriptedAlchemy/tracedecay/commit/97d4a7135102e87d6e3a18fed046a7e610dbb7b2))
* **hooks:** settle cooperatively superseded producer work ([4e6d11a](https://github.com/ScriptedAlchemy/tracedecay/commit/4e6d11aba2dfacdaad88311087fa9733da01a190))
* **host-admission:** one wake per replay kick; signal-driven daemon tests ([2254620](https://github.com/ScriptedAlchemy/tracedecay/commit/2254620fddaf39afb6780610b35c1db4ece926a7))
* **identity:** preserve nested checkout scope authority ([d7a8cd6](https://github.com/ScriptedAlchemy/tracedecay/commit/d7a8cd6d54fd040c4e4aa31d0bf73736fdcd9c35))
* **identity:** retain enrolled monorepo package scope ([651a822](https://github.com/ScriptedAlchemy/tracedecay/commit/651a8221a4abbde355447045b4437e78fce5235e))
* **identity:** share indexed scope identities across surfaces ([600b671](https://github.com/ScriptedAlchemy/tracedecay/commit/600b671545e92fe406d9df823f0774a1b2c81e25))
* **index:** retain completed readings at readiness deadline ([90b2326](https://github.com/ScriptedAlchemy/tracedecay/commit/90b2326f8e1fc238ff4f07fe3c9abcc4d501cbf6))
* **index:** retain stale owners when source admission is unreadable ([1027ce0](https://github.com/ScriptedAlchemy/tracedecay/commit/1027ce091c5b2e370f7184c4116a3fef2e3b208a))
* integrate reviewed runtime and application repairs ([1ea485b](https://github.com/ScriptedAlchemy/tracedecay/commit/1ea485bfc3adae066edbaec037a011fadfb5827e))
* **lcm:** budget context in o200k tokens instead of words ([6c15336](https://github.com/ScriptedAlchemy/tracedecay/commit/6c15336fbde7aa84ee39307c65d22c7c7b1fe6ab))
* **lcm:** enforce context budgets in o200k tokens, not words ([334a226](https://github.com/ScriptedAlchemy/tracedecay/commit/334a226d60fc6fe62be0f19e3dba53fa5f138c59))
* **lsp:** distinguish diagnostic headers from message text ([8eed2f3](https://github.com/ScriptedAlchemy/tracedecay/commit/8eed2f310121cb774178542480c8c520998a7693))
* **lsp:** preserve TypeScript diagnostic paths and parse failures ([d64d4f8](https://github.com/ScriptedAlchemy/tracedecay/commit/d64d4f801893b89bd19b47408267f2e582fbb842)), closes [#4202](https://github.com/ScriptedAlchemy/tracedecay/issues/4202)
* **lsp:** preserve TypeScript diagnostics and reject false-clean checks ([5f09e01](https://github.com/ScriptedAlchemy/tracedecay/commit/5f09e01ec8b3d1d4eccab868e16fc0c5004974d8))
* **maintenance:** restate the lost-store restart after the probe ([f8f2afa](https://github.com/ScriptedAlchemy/tracedecay/commit/f8f2afa5a8930acacffd5e7f90570a3bb5117256))
* **mcp:** preserve live graph request cancellation ([fb85df8](https://github.com/ScriptedAlchemy/tracedecay/commit/fb85df8f111522e3c1e17581c3d74fbfd841ec3c))
* **memory:** drop mimalloc owner heaps that crash on delete ([#4152](https://github.com/ScriptedAlchemy/tracedecay/issues/4152)) ([d541668](https://github.com/ScriptedAlchemy/tracedecay/commit/d54166818208e67ad779271c4ea1e5d5d4d62977))
* **memory:** separate process and cgroup admission budgets ([6914cc8](https://github.com/ScriptedAlchemy/tracedecay/commit/6914cc8d77cc202bfeeb01216a74fbcafb71da7a))
* **observability:** bound shutdown drains by the caller's deadline ([9a16394](https://github.com/ScriptedAlchemy/tracedecay/commit/9a163944d80787b9cc62fdb0c733fdca9a4375c2))
* **observability:** bound shutdown drains by the caller's deadline ([685ece9](https://github.com/ScriptedAlchemy/tracedecay/commit/685ece9971f51f73181b4efa075f31c745aa8588)), closes [#4175](https://github.com/ScriptedAlchemy/tracedecay/issues/4175)
* **privacy:** detect sparse token pairs in UUID paths ([2010a84](https://github.com/ScriptedAlchemy/tracedecay/commit/2010a8457c67ed2fc770d0b502ea01295b3e8752))
* **privacy:** detect uneven split tokens in UUID paths ([667387e](https://github.com/ScriptedAlchemy/tracedecay/commit/667387e1406aca5cb59debfdc34c6c91ccefed2a))
* **privacy:** infer split tokens without fragment cutoffs ([557f933](https://github.com/ScriptedAlchemy/tracedecay/commit/557f9333b5b4fb0fbe359f46f144c077399b5c2e))
* **privacy:** isolate entropy runs in UUID paths ([d4a2256](https://github.com/ScriptedAlchemy/tracedecay/commit/d4a2256e21b5f72b06eb92326685ef07edc660e7))
* **privacy:** preserve ordinary sparse directory pairs ([4323288](https://github.com/ScriptedAlchemy/tracedecay/commit/43232887a2335b6e4f8e042fe5b7c32052ca8aa9))
* **privacy:** preserve UUID directory paths in entropy scans ([18513ff](https://github.com/ScriptedAlchemy/tracedecay/commit/18513ffd2fd86bd18794294d4bc57561e89387c3))
* **project-open:** join blocking work an aborted open still owns ([fe8569b](https://github.com/ScriptedAlchemy/tracedecay/commit/fe8569b3f5484438f157af374991b775f180e9fc))
* **project-open:** move blocking credential and hook work off workers ([e14cb03](https://github.com/ScriptedAlchemy/tracedecay/commit/e14cb036e83f43e151c421ea362431fb2f5606f9))
* **projection:** keep the stored cwd when a session names another ([cf66a51](https://github.com/ScriptedAlchemy/tracedecay/commit/cf66a51ac1a3d636b0f746b9f938df981a8d1fef))
* **projection:** settle passes parked on terminal session collisions ([d1539a1](https://github.com/ScriptedAlchemy/tracedecay/commit/d1539a103dfcad1d85abc41c3e8348388a35b858))
* remove the worldwide token counter ([6fef056](https://github.com/ScriptedAlchemy/tracedecay/commit/6fef056b11b2ac843bf82e43be0c70b686c5fbb5))
* **runtime-core:** drain held stores until the store-close deadline ([952d101](https://github.com/ScriptedAlchemy/tracedecay/commit/952d101d12756aecccca586e1a836864c7e60762))
* **runtime-core:** drain held stores until the store-close deadline ([145aa42](https://github.com/ScriptedAlchemy/tracedecay/commit/145aa42e338d67831877dda6661994b6e0e74fb0)), closes [#4175](https://github.com/ScriptedAlchemy/tracedecay/issues/4175)
* **runtime-core:** end the store-close drain before its deadline ([b674d41](https://github.com/ScriptedAlchemy/tracedecay/commit/b674d41537306551f2dc0545df8c0dda81a7eaa9)), closes [#4175](https://github.com/ScriptedAlchemy/tracedecay/issues/4175)
* **rusqlite:** attribute native writer waits to their storage caller ([9bf0c3d](https://github.com/ScriptedAlchemy/tracedecay/commit/9bf0c3dfd87b0ab8c7c30ee5dc6f19427cbc1ac0))
* **sdk:** close abandoned operation streams ([0b7c2f6](https://github.com/ScriptedAlchemy/tracedecay/commit/0b7c2f653bc9ddc30f15867b51c9ae8ab2ca4815)), closes [#4209](https://github.com/ScriptedAlchemy/tracedecay/issues/4209)
* **sdk:** close abandoned SSE responses when a watcher stops ([0fa6ce8](https://github.com/ScriptedAlchemy/tracedecay/commit/0fa6ce80654051fb21fdf0f50054d55f95d02127))
* **sdk:** spend reconnect budget on failed connects in both SDKs ([8fa2da8](https://github.com/ScriptedAlchemy/tracedecay/commit/8fa2da861f312aa8f4c399c17941cef9b6a55d3e))
* **sdk:** treat unavailable as a terminal stream event ([7aaebfd](https://github.com/ScriptedAlchemy/tracedecay/commit/7aaebfda5430bb2b9c3d54eef3f64a744cf6568f))
* **sdk:** unavailable terminal event and reconnect budget for failed connects ([5c0b372](https://github.com/ScriptedAlchemy/tracedecay/commit/5c0b372e364159c3ea1639fde0107c74185185c9))
* **sessions:** attach history before waking refresh workers ([cc061b4](https://github.com/ScriptedAlchemy/tracedecay/commit/cc061b40e7ceea690b8c826aded5d0074ab70fe9))
* **sessions:** preserve canonical message directory scopes ([4c0e1fc](https://github.com/ScriptedAlchemy/tracedecay/commit/4c0e1fc6a7594992a1f24641784bf10b0e5009aa))
* **settings:** label reconciliation as receipt state ([a14674c](https://github.com/ScriptedAlchemy/tracedecay/commit/a14674cb0e111cf9c89a91f0f440a32693e6bb5e))
* **settings:** separate saved commits from reconciliation ([79a6779](https://github.com/ScriptedAlchemy/tracedecay/commit/79a6779f8dbcfa1705f233926508e3d7be44e7f6))
* **source-edit:** scope-aware rename collision hazards ([628b04a](https://github.com/ScriptedAlchemy/tracedecay/commit/628b04a814aed654fb0b393219ac6727eefcee49))
* **source-edit:** scope-aware rename collision hazards ([eaaf0c0](https://github.com/ScriptedAlchemy/tracedecay/commit/eaaf0c0da97e6c425e01401015e01fcc2a6c8639))
* **storage:** adopt through anchors only with remote agreement ([c4c58c5](https://github.com/ScriptedAlchemy/tracedecay/commit/c4c58c590281a77fabc52b1e47db369c46bbf18f))
* **storage:** clear profile pins when a lost runtime is evicted ([05a8f65](https://github.com/ScriptedAlchemy/tracedecay/commit/05a8f654ede63f3b424d26ec4a3c1d6b5cb59ebc))
* **storage:** close a lost file's readers before its key reopens ([5f2a7b1](https://github.com/ScriptedAlchemy/tracedecay/commit/5f2a7b18f69d9948c9f1ab8ead69a27ebb5421fe))
* **storage:** close a lost file's readers before its key reopens ([b1678f6](https://github.com/ScriptedAlchemy/tracedecay/commit/b1678f69dd0c054a148ba7eff38bf5adcea07e73))
* **storage:** close the lost writer and report FileLost to waiters ([46722b3](https://github.com/ScriptedAlchemy/tracedecay/commit/46722b39230f244fa0b92ffb746137f3817413de))
* **storage:** close the lost writer and report FileLost to waiters ([9bb55f0](https://github.com/ScriptedAlchemy/tracedecay/commit/9bb55f093800a9511e9f8e0c7a08520683f95b00)), closes [#4280](https://github.com/ScriptedAlchemy/tracedecay/issues/4280)
* **storage:** discard queued commands when a pool task stops ([7e6a97c](https://github.com/ScriptedAlchemy/tracedecay/commit/7e6a97c375f2cc2dfc85cda15d8141c91436e9e2))
* **storage:** drain without holding the state lock across the join ([e1fc4bb](https://github.com/ScriptedAlchemy/tracedecay/commit/e1fc4bbc339c2c05971f679088fdd2bc541b90af))
* **storage:** keep store pool threads free of sync waits ([0d505ca](https://github.com/ScriptedAlchemy/tracedecay/commit/0d505ca8147086437e24821b9a533c3de43da50b))
* **storage:** keep the scoped-reset refusal for non-SQLite stores ([3211abd](https://github.com/ScriptedAlchemy/tracedecay/commit/3211abd90e02f6538188f4966859c58df3c821c3))
* **storage:** preserve clone adoption and registry lifecycle ([81a1d23](https://github.com/ScriptedAlchemy/tracedecay/commit/81a1d23fb9d5c85292ca57a3d7e32b1d6c5f2cb5))
* **storage:** preserve clone adoption and registry lifecycle ([fc9147a](https://github.com/ScriptedAlchemy/tracedecay/commit/fc9147a11156d43494ec172cc6c91d1cfe5b75e0))
* **storage:** refuse or adopt every sync wait on a pool thread ([b18a826](https://github.com/ScriptedAlchemy/tracedecay/commit/b18a82622adaf295680003481f5cd9469f26de6f))
* **storage:** retain native roots during registry reaping ([4e7dd78](https://github.com/ScriptedAlchemy/tracedecay/commit/4e7dd780c567c172d024c8ae4fb91ce6fecd5a74))
* **storage:** retry writer queries across WAL recovery on the pool ([6c6c556](https://github.com/ScriptedAlchemy/tracedecay/commit/6c6c556f70147f1a10aab149da6e0581e60767ca))
* **storage:** revalidate reap plans before deleting registry rows ([aa9275f](https://github.com/ScriptedAlchemy/tracedecay/commit/aa9275fce04941a2e68146fca2967ea287af183b))
* **storage:** revalidate registry reap candidates before applying ([7e7d200](https://github.com/ScriptedAlchemy/tracedecay/commit/7e7d200a3e9ec40dd3848316492c27375e5753d0))
* **storage:** size free pages from the header, not a reader ([5daa37d](https://github.com/ScriptedAlchemy/tracedecay/commit/5daa37d1a3db617238e4503e920cb823a5c28a08))
* **storage:** size the store pool to the host, at least six threads ([84f8994](https://github.com/ScriptedAlchemy/tracedecay/commit/84f89949416dcb3d3b6d2778e4338965b0e0abf7))
* **storage:** withdraw only the roots a registration added ([59b1b73](https://github.com/ScriptedAlchemy/tracedecay/commit/59b1b734e9f4e6ef0f8c32823a5a98db05d68658))
* **telemetry:** stop re-walking stores too large for dbstat ([073c00a](https://github.com/ScriptedAlchemy/tracedecay/commit/073c00a674c67a5812bf0da047b17b8be8a019f4))
* **tests:** hold the dashboard fixture shard its marker names ([994e070](https://github.com/ScriptedAlchemy/tracedecay/commit/994e070b8423259c760257b7d20d439144d4fc4d))
* **tests:** hold the dashboard fixture shard its marker names ([1e34ead](https://github.com/ScriptedAlchemy/tracedecay/commit/1e34eadad5fbe2b4292c7a6fe91fd05b0a7571cd))
* **work:** cover app-server cancellation through the production spawn path ([c167057](https://github.com/ScriptedAlchemy/tracedecay/commit/c16705738ecb5e783995928ee631b7ed4ee77c00))
* **workflow:** skip fan-out children that settle before fail-fast ([e60da70](https://github.com/ScriptedAlchemy/tracedecay/commit/e60da70b35e48f9fed7e68dfa03789dc79fe6bf8))
* **work:** let the coordinator deadline seal app-server timeouts ([f147373](https://github.com/ScriptedAlchemy/tracedecay/commit/f14737358899db4d49f5dcabce4ad4d92c9ebe62))
* **work:** make managed placement roots exclusive across actors ([84a4321](https://github.com/ScriptedAlchemy/tracedecay/commit/84a4321b057ee45676da7a0a2fe09e28d9408315))
* **work:** make placement root exclusive across actors ([e84ff03](https://github.com/ScriptedAlchemy/tracedecay/commit/e84ff0328c5ea1b7cdda1e3ee2b7566e78df2549))
* **work:** preserve storage failure causes, narrow version conflicts ([4193608](https://github.com/ScriptedAlchemy/tracedecay/commit/4193608d7984f228f793a18c34078d7ec101d10e))
* **work:** preserve storage failure causes, narrow version conflicts ([880c312](https://github.com/ScriptedAlchemy/tracedecay/commit/880c312e8f07c13db65b4d75e5f333fd50a12af0))
* **work:** settle dispatch past a dropped caller, block off workers ([b888a2f](https://github.com/ScriptedAlchemy/tracedecay/commit/b888a2fd45959cc144d919aec01883c7c791ac3a))


### Performance Improvements

* **configuration:** avoid runtime rebuilds during claim checks ([14bdcf6](https://github.com/ScriptedAlchemy/tracedecay/commit/14bdcf693302cece7452a313586827764f7d044b))
* **sessions:** pin Codex discovery pages outside the hub lock ([f2057f2](https://github.com/ScriptedAlchemy/tracedecay/commit/f2057f20882141d1ef5617f4b38411457d90f4d2))
* **sessions:** pin Codex discovery pages outside the hub lock ([f9bfc82](https://github.com/ScriptedAlchemy/tracedecay/commit/f9bfc8205f035523e9a753670527fc7e107c9934)), closes [#4176](https://github.com/ScriptedAlchemy/tracedecay/issues/4176)
* **sessions:** wait for git evidence reads off the native worker ([4ea3c25](https://github.com/ScriptedAlchemy/tracedecay/commit/4ea3c2518a9b8442ee5e59e7ec2f2e423c25a332))

## [1.0.0-beta.88](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.87...v1.0.0-beta.88) (2026-10-16)


### Features

* **codex:** serve the full tool list for code mode ([acec445](https://github.com/ScriptedAlchemy/tracedecay/commit/acec4458025a2714a99aba6c1df91127835ec606))
* **codex:** serve the full tool list for code mode ([1f1ba88](https://github.com/ScriptedAlchemy/tracedecay/commit/1f1ba88342e043790daf6c0cd25bbc6caf0dfaa8))
* **daemon-service:** log and count skipped Tokio-only paths ([5398e4a](https://github.com/ScriptedAlchemy/tracedecay/commit/5398e4ab8f2dc2aeace56ca0f47f9fb51607ed0a))
* **evals:** measure Codex code-mode runs ([b8e83fd](https://github.com/ScriptedAlchemy/tracedecay/commit/b8e83fdd4159b719ad092dec37bab114e3d3d434))
* **hooks:** open sessions with the skill mandate ([aec7355](https://github.com/ScriptedAlchemy/tracedecay/commit/aec7355354dde87a9316d743a405a5c6cc1ba681))
* **hooks:** open sessions with the skill mandate ([52dd6ff](https://github.com/ScriptedAlchemy/tracedecay/commit/52dd6ffdc5fc6ceb0a378a6dc90c4043fb4a9e05))
* **hosts:** carry the skill mandate on every skill host ([4d13f99](https://github.com/ScriptedAlchemy/tracedecay/commit/4d13f99033635d1a76d4b0d43d01d777c690b982))
* **hosts:** carry the skill mandate on every skill host ([8a3ee6e](https://github.com/ScriptedAlchemy/tracedecay/commit/8a3ee6eecde189a50d3d7cfcd149ae8ee3b25a13))
* **mcp:** shorten the serve instructions for code mode ([e9bcfca](https://github.com/ScriptedAlchemy/tracedecay/commit/e9bcfcabfc1b4cba8be31ac3ed83528d94c533f1))
* **mcp:** shorten the serve instructions for code mode ([27ef73d](https://github.com/ScriptedAlchemy/tracedecay/commit/27ef73d4f3580cb92170fbac8896e25f114ef705))
* **pi:** give the Pi skill the entry-skill shape ([3dd26d2](https://github.com/ScriptedAlchemy/tracedecay/commit/3dd26d2488d7ca15ced0679fac01eee30e7869d9))
* **pi:** give the Pi skill the entry-skill shape ([225547f](https://github.com/ScriptedAlchemy/tracedecay/commit/225547f3fe2877a9afb9429a13fffe97e1d0a626))
* **plugin:** add skip-when exclusions to skill descriptions ([46ea5eb](https://github.com/ScriptedAlchemy/tracedecay/commit/46ea5ebf565a997fd3ef465126ba819ff0fc6f8f))
* **plugin:** add skip-when exclusions to skill descriptions ([4ea1bd3](https://github.com/ScriptedAlchemy/tracedecay/commit/4ea1bd3855cfcd39f04cf47f94a70c30ae2b29fc))
* **plugin:** close each skill with a report contract ([731137a](https://github.com/ScriptedAlchemy/tracedecay/commit/731137a034ff0df5f32b59a912756c35610ff0ea))
* **plugin:** number the steps of multi-step skills ([87a1546](https://github.com/ScriptedAlchemy/tracedecay/commit/87a1546a30c98260c3ed0c4cf63ae42db1c306b0))
* **runtime:** count and log a missing Tokio runtime per site ([a9fea02](https://github.com/ScriptedAlchemy/tracedecay/commit/a9fea020fb77ebf31980ed7cdd1ec03f163f00e6))
* **runtime:** log and count skipped Tokio-only paths ([500f637](https://github.com/ScriptedAlchemy/tracedecay/commit/500f637a26154afbd22388dd6a3e40c59b84e373))
* **runtime:** reap finished native tasks without waiting ([4028461](https://github.com/ScriptedAlchemy/tracedecay/commit/40284617615357cb2b12087d21764bc4e4423cd8))
* **rusqlite-runtime:** count reads that park a native worker ([436aa4d](https://github.com/ScriptedAlchemy/tracedecay/commit/436aa4d3ab53c849a33f4f0e467afe66c1dd377b))
* **rusqlite-runtime:** count reads that park a native worker ([c439a30](https://github.com/ScriptedAlchemy/tracedecay/commit/c439a30f33cec8553ba08bb18ff8fd690605317f))
* **rusqlite-runtime:** flag sync storage waits on native workers ([1d55ea1](https://github.com/ScriptedAlchemy/tracedecay/commit/1d55ea113cace13f19f412a480e946dfb9b80487))
* **rusqlite-runtime:** flag sync storage waits on native workers ([5d4187c](https://github.com/ScriptedAlchemy/tracedecay/commit/5d4187c8c087db95ba978dd7e5f55dc3b79da320))
* **sessions:** add a source sweep that quarantines refused sources ([64e3626](https://github.com/ScriptedAlchemy/tracedecay/commit/64e3626384a9d16c9dd9cc1ac0535a844fc25d76))
* **sessions:** share source quarantine across providers ([771179e](https://github.com/ScriptedAlchemy/tracedecay/commit/771179ee8b77d2fa4943eb287d48811fd6513c02))
* **store:** replace five schema ledgers with one table ([cf97501](https://github.com/ScriptedAlchemy/tracedecay/commit/cf97501a406f1d02b1af36c51b913eafef7d7840))


### Bug Fixes

* **bazel:** name the dated nightly in RUSTUP_TOOLCHAIN for tests ([cdf3b2b](https://github.com/ScriptedAlchemy/tracedecay/commit/cdf3b2be0c8dca9ba61a6496e46d9a755e5df982))
* **capture:** count response items, RFC3339, and Pi turns ([3778581](https://github.com/ScriptedAlchemy/tracedecay/commit/3778581852ca7734b081446d930fb7792d4eff28))
* **clippy:** satisfy the 2026-10-16 nightly lints ([59a6c57](https://github.com/ScriptedAlchemy/tracedecay/commit/59a6c576b47a06667247e4c9ed2e14bd0dd449e8))
* **clippy:** satisfy the 2026-10-16 nightly lints ([6010264](https://github.com/ScriptedAlchemy/tracedecay/commit/6010264a005c6cfdb653d1e88254b3075fbce6a7))
* **cli:** read serve hints off the native workers ([9cbb2c7](https://github.com/ScriptedAlchemy/tracedecay/commit/9cbb2c7d35526a849d3139002d2fb21573cc9914))
* **cli:** run long-lived commands on at least two native workers ([992b2fd](https://github.com/ScriptedAlchemy/tracedecay/commit/992b2fd262233b79c04f22e156f89dfdb660dd28))
* **cli:** skip startup maintenance for every hook command ([37b49d6](https://github.com/ScriptedAlchemy/tracedecay/commit/37b49d63454f8d789917b3a793cc7a7e6ab2976c))
* **cli:** skip startup maintenance for every hook command ([dd69a66](https://github.com/ScriptedAlchemy/tracedecay/commit/dd69a66cab2864146cc688cbeec376dd39b2e9de))
* **code-index:** park the worktree when its worker panics ([9791612](https://github.com/ScriptedAlchemy/tracedecay/commit/9791612b389199116dccad27963e271052ef2802))
* **code-index:** prewarm memory activations on the blocking pool ([f08cf94](https://github.com/ScriptedAlchemy/tracedecay/commit/f08cf9409da292f4f98a97d3610a4d3eca4597aa))
* **code-index:** prewarm memory activations on the blocking pool ([e234185](https://github.com/ScriptedAlchemy/tracedecay/commit/e2341858f303f2cdb0986c52f89f04ae8a33d812)), closes [#4016](https://github.com/ScriptedAlchemy/tracedecay/issues/4016)
* **code-index:** remount cleanly after a retired worker panics ([2aad8b4](https://github.com/ScriptedAlchemy/tracedecay/commit/2aad8b4ecbbd9d743790a012b3765921a6dfc262))
* **code-index:** start demand activation on the native runtime ([2762162](https://github.com/ScriptedAlchemy/tracedecay/commit/276216292c0465ef67fb170848adfa336e507ea9))
* **context-scout:** release a dropped graph's owner and store ([85e3265](https://github.com/ScriptedAlchemy/tracedecay/commit/85e32655cc941ca2e8d356fafc318d115feb932e))
* **daemon-service:** bind federated LSP open to owner authority ([cf46d89](https://github.com/ScriptedAlchemy/tracedecay/commit/cf46d895c6bac0e4d912204f31da42c7210e2b3a))
* **daemon-service:** bind federated LSP open to owner authority ([3c2ef2f](https://github.com/ScriptedAlchemy/tracedecay/commit/3c2ef2f9d404a8550eb0132728364d73756b3cf7)), closes [#3934](https://github.com/ScriptedAlchemy/tracedecay/issues/3934)
* **daemon-service:** run fan-out recovery pages with Tokio entered ([d43f536](https://github.com/ScriptedAlchemy/tracedecay/commit/d43f536a66bb91e59a94fb9a5f58b89bb93f5cd1))
* **daemon-service:** wake the TLS reader when a flush ends the handshake ([5748782](https://github.com/ScriptedAlchemy/tracedecay/commit/574878210b2c128ab6c58b73c03de2fceb245fad))
* **daemon-service:** write scope-set replicas on the blocking pool ([8c7d3ed](https://github.com/ScriptedAlchemy/tracedecay/commit/8c7d3edba184b13e71e190195da5868ee136189b))
* **daemon-service:** write scope-set replicas on the blocking pool ([d4e8c58](https://github.com/ScriptedAlchemy/tracedecay/commit/d4e8c589b14c0e03f266dc23690e446a396a993f))
* **daemon:** abort tasks a timed-out shutdown owner left running ([5072df8](https://github.com/ScriptedAlchemy/tracedecay/commit/5072df81ffa2a6a44501db6e74c3bcf1329dbe54))
* **daemon:** abort-on-drop the test replay worker and box project open ([c9bb5f8](https://github.com/ScriptedAlchemy/tracedecay/commit/c9bb5f873855c1e76aa0523e6b8aa82a9a986d33))
* **daemon:** dispatch broker requests off native workers ([ab27bb6](https://github.com/ScriptedAlchemy/tracedecay/commit/ab27bb6d5fdd4352b1d9228bd8a019ec76759414))
* **daemon:** dispatch broker requests off native workers ([3b0fe06](https://github.com/ScriptedAlchemy/tracedecay/commit/3b0fe06fa733732d7e25ccdfafe2334ccc382a1a)), closes [#4056](https://github.com/ScriptedAlchemy/tracedecay/issues/4056)
* **daemon:** mount the deferred advisory owner off native workers ([e61a820](https://github.com/ScriptedAlchemy/tracedecay/commit/e61a8209b6163eac8a3e8a2b281b7de57e94b909))
* **daemon:** publish reaper termination after its record is released ([773be5c](https://github.com/ScriptedAlchemy/tracedecay/commit/773be5c9810580fbc40d1abdb3b6cb0a6e5ad4c7))
* **daemon:** release session registries a dropped composition held ([e866b8f](https://github.com/ScriptedAlchemy/tracedecay/commit/e866b8fe066a10c48c26728466734ecd85239def))
* **daemon:** release session registries a dropped composition held ([41b29a8](https://github.com/ScriptedAlchemy/tracedecay/commit/41b29a88320b22de997d6ed7a831966daf000a77))
* **daemon:** report lost work without failing daemon shutdown ([6f105f6](https://github.com/ScriptedAlchemy/tracedecay/commit/6f105f6b57b0b6a7c82ceb8dfd928784cefb95e0))
* **daemon:** report lost work without failing daemon shutdown ([86f238e](https://github.com/ScriptedAlchemy/tracedecay/commit/86f238ec7aaae4fff92180ac1f79a9d82ee5f552))
* **daemon:** report retired roots drained despite lossy teardown ([190885f](https://github.com/ScriptedAlchemy/tracedecay/commit/190885f48d0f4c7812767a1d75307946e14764bd)), closes [#4050](https://github.com/ScriptedAlchemy/tracedecay/issues/4050)
* **daemon:** resolve Tokio before taking over a replay root ([5d70807](https://github.com/ScriptedAlchemy/tracedecay/commit/5d7080706a148f79e3f84a0a98ee5e5e5ead7fcf))
* **daemon:** run lifecycle hops in the caller's task ([541e44b](https://github.com/ScriptedAlchemy/tracedecay/commit/541e44b5e8d3d4ecc6926c117a1361600b72d6e2))
* **daemon:** scope replay consumer shutdown to its owner ([cfa3217](https://github.com/ScriptedAlchemy/tracedecay/commit/cfa3217cb4d34a128666efed3c7cde549c4dbaa5))
* **daemon:** slide project-open grant expiry per request ([59bda1f](https://github.com/ScriptedAlchemy/tracedecay/commit/59bda1fb552d9e339d75292524e614078a12bc67))
* **daemon:** slide project-open grant expiry per request ([f7a3c1c](https://github.com/ScriptedAlchemy/tracedecay/commit/f7a3c1c6823f2d0fabad7f52ed9633ae75147bb5))
* **daemon:** truthful drain receipts under load ([ce8a863](https://github.com/ScriptedAlchemy/tracedecay/commit/ce8a863a64f5a89a8a183cd4f2af56c8f54f8a28))
* **deps:** build for asupersync 0.6 git pin and blocking-pool default ([36042d9](https://github.com/ScriptedAlchemy/tracedecay/commit/36042d9730e46919c5f7d0a5d627df57bebd1f76))
* **deps:** pin tree-sitter-rust to our fork of upstream with [#301](https://github.com/ScriptedAlchemy/tracedecay/issues/301) ([7e97df1](https://github.com/ScriptedAlchemy/tracedecay/commit/7e97df1f4ff64e251b4fb6abc30373a3ec3608f9))
* **deps:** pin tree-sitter-rust to our fork of upstream with [#301](https://github.com/ScriptedAlchemy/tracedecay/issues/301) ([aaba694](https://github.com/ScriptedAlchemy/tracedecay/commit/aaba694db16e2cdd294b2254074e7cac2f29ab9a))
* **deps:** raise recursion limit for asupersync 0.6 Send proofs ([7a50eaa](https://github.com/ScriptedAlchemy/tracedecay/commit/7a50eaacc697ffc3d6ffad8bba724962fabcd75a))
* **doctor:** bound the authority audit and skip it past its budget ([d56478e](https://github.com/ScriptedAlchemy/tracedecay/commit/d56478e56adb7881987703cc2d620992aef0e05b))
* end leaked recorder workers and Context Scout stores; retry ingest refusals ([02a9fab](https://github.com/ScriptedAlchemy/tracedecay/commit/02a9fabfb44cbe6492445337efd25a929891d368))
* **evals,scout:** run Codex evals on the candidate; keep refined facts ([77a3162](https://github.com/ScriptedAlchemy/tracedecay/commit/77a316279a4939564288b96b1365ac1c7b32c011))
* **evals:** authenticate Claude evals without copying the login ([674bd00](https://github.com/ScriptedAlchemy/tracedecay/commit/674bd0001bcb1502aab047f788a98d6555321501))
* **evals:** authenticate Claude evals without copying the login ([f2bdd58](https://github.com/ScriptedAlchemy/tracedecay/commit/f2bdd588c177fe72ba8cc8fae190bf9335130a16)), closes [#3655](https://github.com/ScriptedAlchemy/tracedecay/issues/3655)
* **evals:** load the candidate Claude plugin hooks ([1fef0c5](https://github.com/ScriptedAlchemy/tracedecay/commit/1fef0c53154707beebd5241f6aabe53a8580c599))
* **evals:** make Codex evals launch the candidate tracedecay ([4b3c76f](https://github.com/ScriptedAlchemy/tracedecay/commit/4b3c76f21a4c6c84d147f838b20501d478d04685))
* **evals:** measure Codex skill loads and score them as routing ([5244a83](https://github.com/ScriptedAlchemy/tracedecay/commit/5244a8314b67bff15248fc5a96598e8bc74e80e7))
* **evals:** read seeded fact ids from the retained result envelope ([812bba9](https://github.com/ScriptedAlchemy/tracedecay/commit/812bba95e49b5d718eac18f7bbd34903bcd7b0e7))
* **evals:** read seeded fact ids from the retained result envelope ([ab85da6](https://github.com/ScriptedAlchemy/tracedecay/commit/ab85da6efcaba6f23dd5ca9e61babd7a359a23bb))
* **evals:** refuse to copy a Codex login that would refresh ([253f0fd](https://github.com/ScriptedAlchemy/tracedecay/commit/253f0fd60c4f680a6e959d9c8d7883a6842539eb))
* **explorer:** relay serve's repeated-query hint to the host ([ff98a5d](https://github.com/ScriptedAlchemy/tracedecay/commit/ff98a5d52a70da5285429d419b3f5d4755c2ac16))
* four load flakes and the remount after a worker panic ([3c026c8](https://github.com/ScriptedAlchemy/tracedecay/commit/3c026c8284d2e520a2b5c8220b75f5d0ce6892e7))
* **global-db:** keep stack-delivery counts on their partial indexes ([256c309](https://github.com/ScriptedAlchemy/tracedecay/commit/256c30912947f415eac312879bf241d5e8832a74))
* **global-db:** reconcile a cursor advance behind its receipt ([503059b](https://github.com/ScriptedAlchemy/tracedecay/commit/503059bedd66bf6e9fea2fb2847b6f7d3e01c8e3))
* **global-db:** reconcile a cursor advance behind its receipt ([6c62000](https://github.com/ScriptedAlchemy/tracedecay/commit/6c620007424cc9d0451fa3e874e6ac55b7465b7a)), closes [#4012](https://github.com/ScriptedAlchemy/tracedecay/issues/4012)
* **hooks:** classify cursor tool events by tool before text ([c0d8f24](https://github.com/ScriptedAlchemy/tracedecay/commit/c0d8f2403fb91666fd69bd2eec314d370c5728f1))
* **hooks:** classify cursor tool events by tool before text ([62765ff](https://github.com/ScriptedAlchemy/tracedecay/commit/62765ff7d9fe4bb5d221a1445953b1ab78c14545))
* **hooks:** settle hint analytics on codex and cursor hooks ([2d7118b](https://github.com/ScriptedAlchemy/tracedecay/commit/2d7118b80e8ab21f3ef9a6a09192543ad3b408bc))
* **hooks:** settle hint analytics on codex and cursor hooks ([9461a1a](https://github.com/ScriptedAlchemy/tracedecay/commit/9461a1a87a44a03da8d01dc7609c4c2acf46d781))
* **hooks:** stop in-repo paths triggering cross-project hint ([c1c0576](https://github.com/ScriptedAlchemy/tracedecay/commit/c1c057672323bd613ccb29c8bf831d23c4644aa7))
* **hooks:** stop in-repo paths triggering cross-project hint ([5ccea9b](https://github.com/ScriptedAlchemy/tracedecay/commit/5ccea9bea32a34f8dece2e1edb438627ce0d9db5))
* **mcp:** advertise redundancy limits in the tool schema ([edcd37d](https://github.com/ScriptedAlchemy/tracedecay/commit/edcd37d6cc019aa0987aa6bc9b525080605c2c05))
* **mcp:** advertise redundancy limits in the tool schema ([e6410d2](https://github.com/ScriptedAlchemy/tracedecay/commit/e6410d24eb7a152268bd1085d62d248b6fdb15dc))
* **mcp:** fingerprint the template store the way admission reads it ([22a74c2](https://github.com/ScriptedAlchemy/tracedecay/commit/22a74c2d803ee7be83d54346a7324366827bfeda))
* **mcp:** follow rmcp 3.5's lifecycle in the session loop ([3133aee](https://github.com/ScriptedAlchemy/tracedecay/commit/3133aee0388b86bc449e4e9aed940e3c4e7af9f3))
* **mcp:** match todo markers as uppercase words only ([0b231d0](https://github.com/ScriptedAlchemy/tracedecay/commit/0b231d0e98569a419f37b09d92fea33c6998244e))
* **mcp:** match todo markers as uppercase words only ([4578bf4](https://github.com/ScriptedAlchemy/tracedecay/commit/4578bf4ba21d7ebe97188fa32379f7dc0f94b158))
* **native-runtime:** never hand a panicked settlement to the runtime ([16c3835](https://github.com/ScriptedAlchemy/tracedecay/commit/16c3835245d3d24d15fe900a75fc583ec22b6d30))
* **nightly:** box context-holding runtime futures ([d2a98d8](https://github.com/ScriptedAlchemy/tracedecay/commit/d2a98d82df726debdb4d653bdc11827e84ba1b6a))
* **nightly:** fit master's new code under nightly clippy ([7553a48](https://github.com/ScriptedAlchemy/tracedecay/commit/7553a4829851cd3636d475f328f835eaf8c64085))
* **nightly:** keep RuntimeHandle out of Send proofs ([97a8bf0](https://github.com/ScriptedAlchemy/tracedecay/commit/97a8bf0add9c636bc65f7747ab542ec506c4e9d8))
* **nightly:** restore [#3909](https://github.com/ScriptedAlchemy/tracedecay/issues/3909) Send proofs lost in the master merge ([d254805](https://github.com/ScriptedAlchemy/tracedecay/commit/d254805c0303ed61706e6f470496871fce591c6b))
* **nightly:** satisfy clippy and the toolchain probe ([f565c94](https://github.com/ScriptedAlchemy/tracedecay/commit/f565c9476307a63d2963423f175f5b220526253b))
* **nightly:** shorten Send proofs that overflow rustc ([57c8499](https://github.com/ScriptedAlchemy/tracedecay/commit/57c8499b3974be12ae8ef55749d3d380e90b0651))
* **nightly:** split remaining Send proofs that overflow rustc ([feaa6c9](https://github.com/ScriptedAlchemy/tracedecay/commit/feaa6c9b23e900283108a9aa6d9852ea5868c4db))
* **observability:** end the recorder worker when its owner drops ([07cf924](https://github.com/ScriptedAlchemy/tracedecay/commit/07cf924d9d94b23a0f5a73dabf6aa99238bf7bc5))
* **observability:** report a removed receipt spool as removed ([12b6d63](https://github.com/ScriptedAlchemy/tracedecay/commit/12b6d63d95275b5f05b741189d904f1813d614b0))
* **plugin:** say when to load each skill in its description ([eb49d7d](https://github.com/ScriptedAlchemy/tracedecay/commit/eb49d7d7f0f9b5410c06858cf57cf4ecca64351a))
* **plugin:** say when to load each skill in its description ([f360423](https://github.com/ScriptedAlchemy/tracedecay/commit/f360423bab03fc939a25f628c8795868cc967404))
* **projection:** rebuild corrupt output-state cache instead of stalling ([41219a6](https://github.com/ScriptedAlchemy/tracedecay/commit/41219a649af34313b2dd8fda7cba595f0a0489c6))
* **projection:** rebuild corrupt output-state cache instead of stalling ([d2d01c5](https://github.com/ScriptedAlchemy/tracedecay/commit/d2d01c516fc7d386c46753a4daf9d6439bd788cb))
* **remote-tls:** audit wall-clock waits, fix two late-poll listener bugs ([2aed4c5](https://github.com/ScriptedAlchemy/tracedecay/commit/2aed4c51c3e3849926485245e753ba505d6e9ea4))
* **remote-tls:** read waiting request bytes before the request deadline ([27e7e85](https://github.com/ScriptedAlchemy/tracedecay/commit/27e7e85cd0d57f6b413470747f27915ddd85c9bc))
* **remote-tls:** restart handshake deadlines on late listener reads ([f60afb8](https://github.com/ScriptedAlchemy/tracedecay/commit/f60afb87b420b690eb3b731b9a86ae46affff3fc))
* **remote-tls:** restart handshake deadlines on late listener reads ([d5499c8](https://github.com/ScriptedAlchemy/tracedecay/commit/d5499c852d99db2a29b9583cf374139606e53f75))
* **remote-tls:** start the request deadline at the peer's first byte ([fb91c11](https://github.com/ScriptedAlchemy/tracedecay/commit/fb91c119a72e4fa85d8eef8cd4725a503a3caed8))
* repair two runtime acceptance reds on master ([4df9017](https://github.com/ScriptedAlchemy/tracedecay/commit/4df9017f3a154a494a535ee28db4ed9e623e73ad))
* **runtime:** count long native polls instead of failing the task ([683bf20](https://github.com/ScriptedAlchemy/tracedecay/commit/683bf20c671c8502cf955de5fa57492153c9d917))
* **runtime:** count long native polls instead of failing the task ([b8bce81](https://github.com/ScriptedAlchemy/tracedecay/commit/b8bce81923e4102050442aedf8881b01b45eb572))
* **runtime:** hand LIFO wakes to an idle worker ([d8d3893](https://github.com/ScriptedAlchemy/tracedecay/commit/d8d38932097a473a803998de2be58d205efccd0e))
* **runtime:** hand LIFO wakes to an idle worker ([5f4ff6a](https://github.com/ScriptedAlchemy/tracedecay/commit/5f4ff6ae6153ea5a76c1fb3b651500e4698a7eab))
* **runtime:** keep Tokio calls out of native blocking closures ([9c5dabf](https://github.com/ScriptedAlchemy/tracedecay/commit/9c5dabfe93aa69474927abe3610b2f0a9478394f))
* **runtime:** name the real spawn site in long-poll warnings ([5ec9585](https://github.com/ScriptedAlchemy/tracedecay/commit/5ec9585a479f4ddeff257a0238025d72341c51b2))
* **runtime:** patch asupersync reactor handoff, guard long polls ([42489e6](https://github.com/ScriptedAlchemy/tracedecay/commit/42489e63245622e2ebe97dea0711e99bce51b24a))
* **runtime:** patch asupersync to hand off its reactor ([#3994](https://github.com/ScriptedAlchemy/tracedecay/issues/3994)) ([083f603](https://github.com/ScriptedAlchemy/tracedecay/commit/083f60357feaea748d7cf834f1bfece382645009))
* **runtime:** run blocking work inline under spawn_off_native_thread ([783ddaf](https://github.com/ScriptedAlchemy/tracedecay/commit/783ddaf54e5b33068c9186dda797ca3e4dcb29b6))
* **runtime:** trim off the native poll and park panicked workers ([603ec9f](https://github.com/ScriptedAlchemy/tracedecay/commit/603ec9fdbe2519fd839d0fd0fd0fc17da33bdbbb))
* **runtime:** uninstall the Tokio runtime before shutting it down ([77a8c7c](https://github.com/ScriptedAlchemy/tracedecay/commit/77a8c7ceda22fc51a68029cd54d085c025d391a9))
* **rusqlite-runtime:** defer checkpoints a foreign checkpointer blocks ([0e08b4f](https://github.com/ScriptedAlchemy/tracedecay/commit/0e08b4fceff89e5b4e6597a835aca8e1e0e050b9))
* **rusqlite-runtime:** defer checkpoints a foreign checkpointer blocks ([59267d5](https://github.com/ScriptedAlchemy/tracedecay/commit/59267d5702a677104f4df9fcf506e15cc687eb2d))
* **rusqlite-runtime:** log native storage waits once per call site ([f3ce774](https://github.com/ScriptedAlchemy/tracedecay/commit/f3ce77419e33447db5da4e761374edfe74abce06))
* **rusqlite-runtime:** log native storage waits once per call site ([4470e43](https://github.com/ScriptedAlchemy/tracedecay/commit/4470e436e6855d6c8f61a8035c0dbdb89d86db59))
* **rusqlite-runtime:** pin the ledger future locally ([e3ab12c](https://github.com/ScriptedAlchemy/tracedecay/commit/e3ab12c90ec8475cd1b0fb9645ea4f012821cc3a))
* **rusqlite-runtime:** pin the ledger future locally ([98c4ea7](https://github.com/ScriptedAlchemy/tracedecay/commit/98c4ea716db9600837652efedf90ff137ad4c3cf))
* **scout:** keep stated codes and stop inferred facts in refinement ([92084ef](https://github.com/ScriptedAlchemy/tracedecay/commit/92084effb27cd3af050c7df2d9a4315cd4df0eb0))
* **serve:** digest JSON answers without their per-call fields ([267323e](https://github.com/ScriptedAlchemy/tracedecay/commit/267323e70ead57d594d6331d9686e2b38ee80d97))
* **serve:** drop invalid requests from the repeated-query window ([81890e3](https://github.com/ScriptedAlchemy/tracedecay/commit/81890e36ca93d635963c2697b63576e929604093))
* **serve:** repeat-read pointers and hints for JSON and the explorer ([10f27b6](https://github.com/ScriptedAlchemy/tracedecay/commit/10f27b676c416ca49f421ea1957c915e3469b8f7))
* **sessions:** a drainer that loses a head continues the drain ([b3211f9](https://github.com/ScriptedAlchemy/tracedecay/commit/b3211f9160ed2f399660982d6d01e366151310e0))
* **sessions:** continue a lost drain race; report a removed spool ([d341bf9](https://github.com/ScriptedAlchemy/tracedecay/commit/d341bf97deac92fd37f6394dc8c20755b12ad33c))
* **sessions:** keep a hook's refusal when its sweep has no ledger ([8739b0d](https://github.com/ScriptedAlchemy/tracedecay/commit/8739b0d46cb80d28e837fd244bdc71b37e3e262a))
* **sessions:** keep a refused history pass queued while idle ([d7ef9f9](https://github.com/ScriptedAlchemy/tracedecay/commit/d7ef9f9c09ebec4817d23836a532a52f6f0d39b1))
* **sessions:** keep permanent failures of a retried provider run ([d1f0709](https://github.com/ScriptedAlchemy/tracedecay/commit/d1f0709bc0eca2b5c5ccefb340e24c122902e7d1))
* **sessions:** project each Codex prompt once ([b125df0](https://github.com/ScriptedAlchemy/tracedecay/commit/b125df07caa44fdc8d8ebff4a020a25a6e22c33d))
* **sessions:** project each Codex prompt once ([4c1d259](https://github.com/ScriptedAlchemy/tracedecay/commit/4c1d2590112edca576c2595b6370989ec3ce2a46))
* **sessions:** quarantine a permanently refused claude source ([05a5217](https://github.com/ScriptedAlchemy/tracedecay/commit/05a5217239fad1f1a51a1195192bf5d81a58a10b))
* **sessions:** quarantine a permanently refused Claude source ([398c67c](https://github.com/ScriptedAlchemy/tracedecay/commit/398c67cf649842fb36340f3b05b5393fb33300af))
* **sessions:** quarantine permanently refused Codex sources ([08288be](https://github.com/ScriptedAlchemy/tracedecay/commit/08288be2b2a32c2abd6b87f099ee5e216315c954))
* **sessions:** quarantine permanently refused Codex sources ([e6c4ad8](https://github.com/ScriptedAlchemy/tracedecay/commit/e6c4ad8e6632a8072a64c9567c28a9802d73313c)), closes [#4012](https://github.com/ScriptedAlchemy/tracedecay/issues/4012)
* **sessions:** quarantine refused Cursor composers and chat stores ([d68ce4b](https://github.com/ScriptedAlchemy/tracedecay/commit/d68ce4b5768d762036c946a257ca80582dbc2a98))
* **sessions:** quarantine refused Cursor composers and chat stores ([a2c90b7](https://github.com/ScriptedAlchemy/tracedecay/commit/a2c90b74900b74d062e53d79a2367b9e7b66ed6a))
* **sessions:** quarantine refused hermes sessions, not the state.db ([cbd807d](https://github.com/ScriptedAlchemy/tracedecay/commit/cbd807d2ee4f6723448dbcf43edcac1a808ced4e))
* **sessions:** quarantine refused Hermes sessions, not the state.db ([935fc9e](https://github.com/ScriptedAlchemy/tracedecay/commit/935fc9e6ae23329f685968f7bf2b552a7c345060))
* **sessions:** quarantine refused JSONL agent transcripts ([b300825](https://github.com/ScriptedAlchemy/tracedecay/commit/b300825574258033563f472214e7b51945debcb7))
* **sessions:** quarantine refused Kiro and Cline-family snapshots ([75f3202](https://github.com/ScriptedAlchemy/tracedecay/commit/75f32024818e8ea9540c4df92d0eddbc648f525d))
* **sessions:** quarantine refused Kiro and Cline-family snapshots ([6428e0d](https://github.com/ScriptedAlchemy/tracedecay/commit/6428e0df02e52588f6502f6f6443fc8f0b67497d))
* **sessions:** quarantine refused OpenCode sessions ([ef8e351](https://github.com/ScriptedAlchemy/tracedecay/commit/ef8e351000cac68bb308e2660d7a60f318e8707b))
* **sessions:** quarantine refused OpenCode sessions ([38449ce](https://github.com/ScriptedAlchemy/tracedecay/commit/38449ce8e5ddfd50803122183df1f375e65978b7))
* **sessions:** quarantine refused Vibe, Pi, Kimi and Cursor transcripts ([c1367d3](https://github.com/ScriptedAlchemy/tracedecay/commit/c1367d3c0bd1bc6db0939ba9ed5f7c86903eba9a))
* **sessions:** run the session review on the daemon's Tokio runtime ([6724a04](https://github.com/ScriptedAlchemy/tracedecay/commit/6724a04f066aa13c8b6af07036d413eb4007d478))
* **sessions:** run the session review on the daemon's Tokio runtime ([6d5cad7](https://github.com/ScriptedAlchemy/tracedecay/commit/6d5cad751deca6e36df124f03c1a66eceb9852ef)), closes [#3940](https://github.com/ScriptedAlchemy/tracedecay/issues/3940)
* **sessions:** settle attribution for dead span worktrees ([db83d48](https://github.com/ScriptedAlchemy/tracedecay/commit/db83d488d8b49e9afaafb31d04e1028a4520d296))
* **sessions:** settle attribution for dead span worktrees ([e7f9f08](https://github.com/ScriptedAlchemy/tracedecay/commit/e7f9f080e707de54f3a26bcc3d12efb6d1046cb0)), closes [#3984](https://github.com/ScriptedAlchemy/tracedecay/issues/3984)
* **sql:** keep a queued transaction call alive when its caller cancels ([fa082dc](https://github.com/ScriptedAlchemy/tracedecay/commit/fa082dc1382adcf018ecc7deab38d52ae62e1d98))
* **store:** trim the allocator off the native convergence poll ([1861453](https://github.com/ScriptedAlchemy/tracedecay/commit/18614534e2f0b62ce2f062b2d378ae346f1a485a))


### Performance Improvements

* **daemon:** serve Work/Workflow requests off native workers ([dca8892](https://github.com/ScriptedAlchemy/tracedecay/commit/dca88929792df8b3840d0b210827bd9ee622701d))
* **daemon:** serve Work/Workflow requests off native workers ([43569e8](https://github.com/ScriptedAlchemy/tracedecay/commit/43569e8a41298eae9104dcf7d18cc5d8af08de49)), closes [#4046](https://github.com/ScriptedAlchemy/tracedecay/issues/4046)
* **runtime:** fail long native task polls in debug builds ([7a63ebe](https://github.com/ScriptedAlchemy/tracedecay/commit/7a63ebeffb68b6652db7f866cf0ab45eb5026352))
* **rusqlite-runtime:** stop recompiling hot ingest statements ([9d72daa](https://github.com/ScriptedAlchemy/tracedecay/commit/9d72daae4088e8988916bbbdb06b2878f0b4f165))
* **rusqlite-runtime:** stop recompiling hot ingest statements ([b0d6a11](https://github.com/ScriptedAlchemy/tracedecay/commit/b0d6a11ed3d94ee17e71882c52ed08a9c6ba1353))
* **sql:** settle SQL statements on the caller, not a native task ([adc4f3d](https://github.com/ScriptedAlchemy/tracedecay/commit/adc4f3ddd063d7b4bc611083ce4e7bd5e676988a))


### Reverts

* **daemon:** dispatch broker requests on the connection task again ([aa99fa1](https://github.com/ScriptedAlchemy/tracedecay/commit/aa99fa182394d3362b06a9a6dcc16468cdd26bf2))
* **daemon:** dispatch broker requests on the connection task again ([7643104](https://github.com/ScriptedAlchemy/tracedecay/commit/76431040ae33e45f39a8551536afaea8c8a44313))

## [1.0.0-beta.87](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.86...v1.0.0-beta.87) (2026-10-13)


### Features

* **automation:** label optimizer output as policy diagnosis ([6ec09d4](https://github.com/ScriptedAlchemy/tracedecay/commit/6ec09d4bf6474ad1e08a39154d7d3fdb7b599cbe)), closes [#3654](https://github.com/ScriptedAlchemy/tracedecay/issues/3654)
* **automation:** label unmeasured skill outcomes as unknown, not failed ([07a0b13](https://github.com/ScriptedAlchemy/tracedecay/commit/07a0b13f376fca2fcfa03ff37566e4646c72597b))
* **automation:** report unmeasured skill use as unknown, not failure ([8c3b636](https://github.com/ScriptedAlchemy/tracedecay/commit/8c3b6361141e8fbb552c1f1f5433e3d12f5ddd03)), closes [#3654](https://github.com/ScriptedAlchemy/tracedecay/issues/3654)
* **cli:** add remote replay-pending for the guided replay step ([d2eebc6](https://github.com/ScriptedAlchemy/tracedecay/commit/d2eebc6ce46b95c5b351b9909f359262f25fd55b))
* **cli:** add remote replay-pending for the guided replay step ([dab4349](https://github.com/ScriptedAlchemy/tracedecay/commit/dab43497bee7ed67399cc8bc37762ccb864aaaf5))
* **cli:** add tracedecay remote revoke --node-id ([bbc62b2](https://github.com/ScriptedAlchemy/tracedecay/commit/bbc62b22a25bb8066bb872b25be19d12b8fc91c1))
* **cli:** save a per-agent catalog profile on install ([b41c4e1](https://github.com/ScriptedAlchemy/tracedecay/commit/b41c4e19d48a1fd7e4fa81485cff1240a0a6e28a))
* **context:** trim the low-value tail of context Code rows ([a45e044](https://github.com/ScriptedAlchemy/tracedecay/commit/a45e04407354c41b5e2ad865e2dc3b2efa7533ea))
* **daemon:** add the local POST /remote-nodes/revoke operator route ([5bc9472](https://github.com/ScriptedAlchemy/tracedecay/commit/5bc94725646b41700cf799e78928e55ee69ccb15))
* **dashboard:** collapse undecoded Work accounting into coverage ([d8f5e3b](https://github.com/ScriptedAlchemy/tracedecay/commit/d8f5e3ba52f83b0f73c68b61200013564ab95783))
* **dashboard:** collapse undecoded Work accounting into coverage ([3171f0e](https://github.com/ScriptedAlchemy/tracedecay/commit/3171f0e82f7045a9188abd9dc5a496bd2dd31abb))
* **dashboard:** link an Agents selection by session id and provider ([6552693](https://github.com/ScriptedAlchemy/tracedecay/commit/65526935585e04ebddeff56cc4de558f04fb290c))
* **dashboard:** link one session across Sessions, Loom and Agents ([6be1680](https://github.com/ScriptedAlchemy/tracedecay/commit/6be16802500c78f49929c95a3bc2f34c7cc606e3))
* **dashboard:** link one session across Sessions, Loom and Agents ([caef6b9](https://github.com/ScriptedAlchemy/tracedecay/commit/caef6b983b16227d05cef4c893faf6fbe0daaca3))
* **dashboard:** partition Work accounting cards by decoded coverage ([e70b538](https://github.com/ScriptedAlchemy/tracedecay/commit/e70b538d4e2111f8b5d309f7b3565be5ace78d5e))
* **evals:** generate a learned skill through the production writer ([bbcea63](https://github.com/ScriptedAlchemy/tracedecay/commit/bbcea6325a991e8f27b126e5fa441ab38726d972)), closes [#3654](https://github.com/ScriptedAlchemy/tracedecay/issues/3654)
* **evals:** grade cost, self-corrections, and learned-skill routing ([58cfb65](https://github.com/ScriptedAlchemy/tracedecay/commit/58cfb65c1d3240df61db6c5ac2cb690639d6bf44)), closes [#3654](https://github.com/ScriptedAlchemy/tracedecay/issues/3654)
* **evals:** qualify learned skills against held-out prompts ([0948f09](https://github.com/ScriptedAlchemy/tracedecay/commit/0948f091a3cada52cfbd58fbd4ddf9b428c28c5d))
* **evals:** run held-out scenarios per learned-skill variant ([054c17a](https://github.com/ScriptedAlchemy/tracedecay/commit/054c17a722a32666a32cb51c632997b737f63cde)), closes [#3654](https://github.com/ScriptedAlchemy/tracedecay/issues/3654)
* **health:** name dimensions without evidence in the health panel ([9664823](https://github.com/ScriptedAlchemy/tracedecay/commit/9664823ae437ee70fc2965f26d12947abe202bbe))
* **health:** name dimensions without evidence in the health panel ([7b15ac5](https://github.com/ScriptedAlchemy/tracedecay/commit/7b15ac58b3029831ec8edcdf98d6b5f3b3795587))
* **health:** refuse health deltas across health definitions ([73a18ff](https://github.com/ScriptedAlchemy/tracedecay/commit/73a18ffc8b3ee8c9ce6ad73a63d37a043560056f))
* **health:** refuse health deltas across health definitions ([a813937](https://github.com/ScriptedAlchemy/tracedecay/commit/a8139378852c34ca3cc3b7169947562a7e05cf13))
* **hosts:** let install select a catalog profile per agent ([d621c26](https://github.com/ScriptedAlchemy/tracedecay/commit/d621c264539777d50cdf6da7bf807303e61b744a))
* **hosts:** render and probe MCP launch args through ServeArgs ([a320c5d](https://github.com/ScriptedAlchemy/tracedecay/commit/a320c5d1ee9023046889d3d01732c7fa2607e183))
* **mcp-catalog:** classify every tool into one category authority ([13fd5e3](https://github.com/ScriptedAlchemy/tracedecay/commit/13fd5e339db4b50c948f4296c4e11ed71c6e72e1))
* **mcp:** select a catalog profile at serve time ([9d35bf7](https://github.com/ScriptedAlchemy/tracedecay/commit/9d35bf76143cf94d2a3af33c4e155be508c0f72b))
* **mcp:** select a catalog profile at serve time (salvage) ([86ed212](https://github.com/ScriptedAlchemy/tracedecay/commit/86ed21258d5667b44fd6d5e25b5dfba91440d218))
* **memory:** report the map_c algebra and demote the capacity estimate ([7a4abdb](https://github.com/ScriptedAlchemy/tracedecay/commit/7a4abdbcace30b4ba355f0418c8195a9f9d6aeb8))
* **memory:** report the map_c algebra label and demote capacity ([ededc6a](https://github.com/ScriptedAlchemy/tracedecay/commit/ededc6a6fbc4781c4fc2fe58079388f228b021f4)), closes [#3651](https://github.com/ScriptedAlchemy/tracedecay/issues/3651)
* **remote:** drain a joined node's pending frames to its authority ([2088736](https://github.com/ScriptedAlchemy/tracedecay/commit/208873653561efb3413741598559487633cd26d7))
* **remote:** drain a joined node's pending frames to its authority ([f2a632c](https://github.com/ScriptedAlchemy/tracedecay/commit/f2a632cca8997b72ddd70a6911431bd8039f9696))
* **remote:** let a node profile join another profile's Brain ([7753b59](https://github.com/ScriptedAlchemy/tracedecay/commit/7753b5989ee404f8b50c02f48bc52da28e094ba3))
* **remote:** let an operator revoke a node's enrollments ([d03d8f4](https://github.com/ScriptedAlchemy/tracedecay/commit/d03d8f4d7939f87ece429c19a73c6c3e31b180f4))
* **remote:** mount guided replay at /remote/replay/pending ([f65ddfb](https://github.com/ScriptedAlchemy/tracedecay/commit/f65ddfbae715069dcceec87fd268838d84a83d89))
* **remote:** refuse a revoked credential's holder with a typed answer ([8c66162](https://github.com/ScriptedAlchemy/tracedecay/commit/8c66162ef68e2b341185a902122e81eeb949ef90))
* **remote:** replay an enrollment's pending frames in sequence order ([e94e84d](https://github.com/ScriptedAlchemy/tracedecay/commit/e94e84d4d2888d29044dc3a1f7e33849fe202ec5))
* **remote:** replay every drained frame in one guided step ([8c62b00](https://github.com/ScriptedAlchemy/tracedecay/commit/8c62b00c1238f8b7a4f2f454b34cb69f28a40bde))
* **remote:** revoke every enrollment a node holds in its store ([bd461d7](https://github.com/ScriptedAlchemy/tracedecay/commit/bd461d76b16ee34ab58bed85f50ed766dda27d34))
* **remote:** salvage node join wiring in progress ([f05a7e3](https://github.com/ScriptedAlchemy/tracedecay/commit/f05a7e3f350f867aa8fcc27b689f731b9209ce2f))
* **remote:** salvage node join work in progress ([0c77564](https://github.com/ScriptedAlchemy/tracedecay/commit/0c77564c7384fe6394056a704487f48d0330feef))
* **runtime:** block dedicated threads on the native runtime ([87ecd3f](https://github.com/ScriptedAlchemy/tracedecay/commit/87ecd3fac08021be8cebfe9a6aec439d7e9a5aff))
* **work:** guided default path for parallel jobs with synthesis ([8e3c074](https://github.com/ScriptedAlchemy/tracedecay/commit/8e3c0748d7593fa4f8e062f6f0c7248ddf19b5db))
* **work:** plan guided Work jobs from observed authority state ([d757fff](https://github.com/ScriptedAlchemy/tracedecay/commit/d757fffa0e13dffbdaece3346b4e17f7f6381470))
* **work:** run guided jobs through Work dispatch in the daemon ([24e110b](https://github.com/ScriptedAlchemy/tracedecay/commit/24e110b973ba87e9121bf0380987816279936ffc))
* **work:** wire the guided advance-job operation (WIP) ([92c5cda](https://github.com/ScriptedAlchemy/tracedecay/commit/92c5cda978a7107ef1d939e03bdfaeb70bce91fb))


### Bug Fixes

* **automation:** refresh skill outcomes in combined review ([d959b57](https://github.com/ScriptedAlchemy/tracedecay/commit/d959b57866f18cd02847fd058102a98dec1a1dca))
* **automation:** refresh skill outcomes in combined review ([5fc9ec0](https://github.com/ScriptedAlchemy/tracedecay/commit/5fc9ec0a8a1db9729d4603741a32fcf6f1517076))
* **automation:** settle skill-writer no-activity skips as skips ([e1478bd](https://github.com/ScriptedAlchemy/tracedecay/commit/e1478bde184a439003a390d91548e40d5d5dc932))
* **automation:** settle skill-writer no-activity skips as skips ([c608e1a](https://github.com/ScriptedAlchemy/tracedecay/commit/c608e1af71553d05fcba1735a9eaa2faedf3c70f))
* **cli:** group tool listing by category, cut on char boundaries ([3720f6a](https://github.com/ScriptedAlchemy/tracedecay/commit/3720f6a2b1247107df68ec67334abef0c967662a))
* **cli:** label a legacy-owned route as replaced in dry runs ([ac8f00b](https://github.com/ScriptedAlchemy/tracedecay/commit/ac8f00ba248d688ec201af2cc75bd13da40210f5)), closes [#3652](https://github.com/ScriptedAlchemy/tracedecay/issues/3652)
* **cli:** write context-mcp for a retired operator-mcp selection ([5c144ab](https://github.com/ScriptedAlchemy/tracedecay/commit/5c144abff63635192df66e043482af1e1fd100ba))
* **code-index-runtime:** drop Tokio timeouts around native discovery ([1280003](https://github.com/ScriptedAlchemy/tracedecay/commit/12800039b78bddc4eee86e137a74df93da783c9c))
* **code-index:** answer dependency admission after its catalog warms ([842b0bd](https://github.com/ScriptedAlchemy/tracedecay/commit/842b0bd06a4b98ab2af346af761db46d02c44b28))
* **code-index:** answer dependency admission after its catalog warms ([d0f9e36](https://github.com/ScriptedAlchemy/tracedecay/commit/d0f9e36c517468b065d1f6126c01c52f383efce5))
* **code-index:** end a re-warm and admit the next under one lock ([f1c4120](https://github.com/ScriptedAlchemy/tracedecay/commit/f1c412082eeb8cc056199c0f7e45a66157333719))
* **code-index:** keep the roster refusal park through text progress ([65db5a0](https://github.com/ScriptedAlchemy/tracedecay/commit/65db5a012fadb2e76c233f825c779f77ea9b9878))
* **code-index:** keep the roster refusal park through text progress ([c39f5e8](https://github.com/ScriptedAlchemy/tracedecay/commit/c39f5e84f81c2a716a12857afe05e241eef580cf))
* **code-index:** open the text build before releasing graph activation ([598b665](https://github.com/ScriptedAlchemy/tracedecay/commit/598b665aeadd19aba21a6a23525cde5860f510f2))
* **code-index:** open the text build before releasing graph activation ([f35c1c4](https://github.com/ScriptedAlchemy/tracedecay/commit/f35c1c425fe3e63704ac1c96ac24f996fbbb2d33))
* **code-index:** release a parked graph once after its first warm ([6788e06](https://github.com/ScriptedAlchemy/tracedecay/commit/6788e06b14ad090e739be8083eb827389472923f))
* **code-index:** serve operator-seated linked worktrees ([b889ae7](https://github.com/ScriptedAlchemy/tracedecay/commit/b889ae7d7f50d483f583977d636be267221c487a))
* **code-index:** wake rewarm waiters when the rewarm thread ends ([780e83b](https://github.com/ScriptedAlchemy/tracedecay/commit/780e83bfb27e8434f7ab16b8faf0a393add1f95f))
* **code-index:** wake rewarm waiters when the rewarm thread ends ([d985b68](https://github.com/ScriptedAlchemy/tracedecay/commit/d985b68e3efc0a97522d1420b9911500d61624c3))
* **codex:** retire the standalone server when the plugin carries MCP ([080369e](https://github.com/ScriptedAlchemy/tracedecay/commit/080369edd4b811b4563e5a653b561b2052eb9107))
* **codex:** verify an MCP-only install through its standalone server ([fe9dabd](https://github.com/ScriptedAlchemy/tracedecay/commit/fe9dabd00a18fca3007b13ea75b93edc4670aecd))
* **daemon:** lease maintenance stores only inside their unit ([612fe48](https://github.com/ScriptedAlchemy/tracedecay/commit/612fe484d5ff60ab819524051e250db969d2a577))
* **daemon:** lease maintenance stores only inside their unit ([afda0e4](https://github.com/ScriptedAlchemy/tracedecay/commit/afda0e47d3306fb4ad65bf6dbdb898ca0546997d))
* **daemon:** park session-less hook boundaries until their lifecycle ([77df23f](https://github.com/ScriptedAlchemy/tracedecay/commit/77df23f1fe3626035e4f1a39618a1bf797a12a55))
* **daemon:** park session-less hook boundaries until their lifecycle ([4ef0f6a](https://github.com/ScriptedAlchemy/tracedecay/commit/4ef0f6a84c20213fda0a3c764a761d9e59fe5526))
* **daemon:** settle unfeasible hook cycles and gate disabled Scout ([5494f60](https://github.com/ScriptedAlchemy/tracedecay/commit/5494f60f89e787211e41747e6a6821201125acb2))
* **daemon:** settle unfeasible hook cycles and gate disabled Scout ([0edab88](https://github.com/ScriptedAlchemy/tracedecay/commit/0edab8896f45b049731532e163aa92d12e7d40bb))
* **daemon:** take the tick's CPU unit after the store listing ([73d0ccd](https://github.com/ScriptedAlchemy/tracedecay/commit/73d0ccd718d75e4fc1ceb035da6074f968967ae7))
* **daemon:** take the tick's CPU unit after the store listing ([eb62cd0](https://github.com/ScriptedAlchemy/tracedecay/commit/eb62cd089dfe0c067a9c4bc261f40975c81407eb))
* **dashboard:** grade Loom commits through the session evidence table ([0862efb](https://github.com/ScriptedAlchemy/tracedecay/commit/0862efbd8f1951c7e7a850f242a4e4175b291dde))
* **dashboard:** link only a selected Agents session, never the default ([eae5477](https://github.com/ScriptedAlchemy/tracedecay/commit/eae547785943183f4127ed7d54175cf3462fda38))
* **dashboard:** name a linked Agents session the tree cannot answer ([738ea1e](https://github.com/ScriptedAlchemy/tracedecay/commit/738ea1e559dd41f7d9425cdf6e644c664928b7aa))
* **dashboard:** open Loom from a bare session id link ([8c8206a](https://github.com/ScriptedAlchemy/tracedecay/commit/8c8206aca26256ecb27ebfc2edaa7c96d8c455fc))
* **dashboard:** share identical session reads and abort Loom's page read ([2ba9831](https://github.com/ScriptedAlchemy/tracedecay/commit/2ba983160c90641d1734059e51b3ad702cbc1bee))
* **deps:** update dependency @openai/mcp-extensions to ^0.2.0 ([aedb65d](https://github.com/ScriptedAlchemy/tracedecay/commit/aedb65d8eff5a07fdbb7dc74d138ba87b600fff0))
* **deps:** update dependency @openai/mcp-extensions to ^0.2.0 ([128ebd0](https://github.com/ScriptedAlchemy/tracedecay/commit/128ebd0c5df5ba9935f32bd1d180b1d46d2f64d4))
* **git:** close abandoned pipe ends when the supervisor returns ([69390d4](https://github.com/ScriptedAlchemy/tracedecay/commit/69390d4de00d026a7c41af63946bea1ceee2b66d))
* **git:** close abandoned pipe ends when the supervisor returns ([791e368](https://github.com/ScriptedAlchemy/tracedecay/commit/791e3688f08565c80f86084db6810aebc32c4e22))
* **git:** open retained repositories at their checkout root ([ddbe518](https://github.com/ScriptedAlchemy/tracedecay/commit/ddbe5187492e6d5cbe77323a77cc0ea531d4d623))
* **git:** read separate-git-dir checkouts as their worktree ([65ee534](https://github.com/ScriptedAlchemy/tracedecay/commit/65ee534d7de6a493276e0a882e7ec6469ea294b9))
* **global-db:** compile drive_until only for tests ([5723123](https://github.com/ScriptedAlchemy/tracedecay/commit/5723123891e154b434ddded1c3258dc3db8db839))
* **global-db:** give authority audits a convergence statement budget ([4a3d70c](https://github.com/ScriptedAlchemy/tracedecay/commit/4a3d70c8b17460ebdacf3684c881d05dc125ff7d))
* **global-db:** give authority audits a convergence statement budget ([045bcf7](https://github.com/ScriptedAlchemy/tracedecay/commit/045bcf7a6e2c731ff9cd84ad11af929ce84bb137)), closes [#3760](https://github.com/ScriptedAlchemy/tracedecay/issues/3760)
* **graph:** hold the serving engine from read admission to drain ([ca7ff3b](https://github.com/ScriptedAlchemy/tracedecay/commit/ca7ff3b7f6d5640c3357717d3419eb5b2f18243e))
* **graph:** hold the serving engine from read admission to drain ([c87d539](https://github.com/ScriptedAlchemy/tracedecay/commit/c87d5398fa9be47e459441a96ad39a2fbb26d717))
* **health:** keep the weakest-dimension instruction in the tool text ([885fcf5](https://github.com/ScriptedAlchemy/tracedecay/commit/885fcf5c949412c1c7ae7589c9494b455191d19e))
* **hooks:** let delivery wait for the daemon's acknowledgement ([3cdbe8e](https://github.com/ScriptedAlchemy/tracedecay/commit/3cdbe8e293877d8ac9aaf9dfed886a3c68f68f01))
* **hooks:** let delivery wait for the daemon's acknowledgement ([caa3315](https://github.com/ScriptedAlchemy/tracedecay/commit/caa3315fd457640bde93fbc976e533a4b4e12643))
* **host-bundle:** migrate legacy operator-mcp receipts in transactions ([a3edfb9](https://github.com/ScriptedAlchemy/tracedecay/commit/a3edfb9bb2ec864a0982dd11cbf6baf5b29f2525))
* **host-bundle:** migrate legacy operator-mcp receipts in transactions ([bba9d49](https://github.com/ScriptedAlchemy/tracedecay/commit/bba9d492b20682c0812bb7fe75e768924aae8a8f)), closes [#3652](https://github.com/ScriptedAlchemy/tracedecay/issues/3652)
* **hosts:** compare Codex standalone MCP args against the profile ([f1713e5](https://github.com/ScriptedAlchemy/tracedecay/commit/f1713e523d8fa6bf1d1fae027f3ce89e5b7a4d98))
* **hosts:** converge MCP selections on one context-mcp server ([7b5eb03](https://github.com/ScriptedAlchemy/tracedecay/commit/7b5eb031b282c14ccdef3150358cbbcb10e5afcf))
* **hosts:** pass the spool drain a binding resolver ([6655012](https://github.com/ScriptedAlchemy/tracedecay/commit/6655012e2ded61cf3b0b6adb97b2ab795e5fe24b))
* **hosts:** pass the spool drain a binding resolver ([76ffc8e](https://github.com/ScriptedAlchemy/tracedecay/commit/76ffc8ec40f5dd95cc08711c3f58da3d7f39d604))
* **hosts:** satisfy clippy and suite call sites for ServeArgs ([444f273](https://github.com/ScriptedAlchemy/tracedecay/commit/444f27367cbdb90fdb259e5138dc427eba5eb85b))
* **lsp:** let local Bazel tests find the rustup rust-analyzer ([fe3fa22](https://github.com/ScriptedAlchemy/tracedecay/commit/fe3fa22c03ed5e59212f6b3ce6ca5b767c6675fa))
* **lsp:** let local Bazel tests find the rustup rust-analyzer ([783b06a](https://github.com/ScriptedAlchemy/tracedecay/commit/783b06a98521973fc969191064dd9cb7d397b8c2))
* **mcp:** route memory and exact-navigation tools by first sentence ([0eb5dab](https://github.com/ScriptedAlchemy/tracedecay/commit/0eb5dab1429cc1d71821f98ce1bf7bfb22c2e1e8))
* **mcp:** route overlapping memory and navigation tools by category ([6ab7690](https://github.com/ScriptedAlchemy/tracedecay/commit/6ab7690d6bc4a9b0009c283e51b5cf4461f18a19))
* **mcp:** satisfy clippy and master's new ToolSurface call sites ([7a703a1](https://github.com/ScriptedAlchemy/tracedecay/commit/7a703a1e2e63d151df0ac7f796e4cb2ed0ac19a5))
* **mcp:** sharpen memory and navigation routing sentences ([a1c4643](https://github.com/ScriptedAlchemy/tracedecay/commit/a1c464390580e6ae4d11991852e14575b1cd4718))
* **observability:** keep rollup maintenance out of shutdown budget ([7ff638a](https://github.com/ScriptedAlchemy/tracedecay/commit/7ff638abf90c901469e29dd5b0207e7cb20830e4))
* **observability:** keep rollup maintenance out of shutdown budget ([1fbdffd](https://github.com/ScriptedAlchemy/tracedecay/commit/1fbdffde456571568529a08530a7acf640fc043b))
* **plugin:** drop the code-explorer's invalid exclude_node_ids advice ([9f7b7d2](https://github.com/ScriptedAlchemy/tracedecay/commit/9f7b7d2568b20f96c0a2e036d35a2d4bb976667f))
* **plugin:** regenerate the ChatGPT extension bundle from current SDK ([b5d3646](https://github.com/ScriptedAlchemy/tracedecay/commit/b5d36466d2e277d4c0a76bb559c94d1978aa4305))
* **pr-tracking:** keep unavailable Git out of missing-branch errors ([1de9197](https://github.com/ScriptedAlchemy/tracedecay/commit/1de9197491de4d7b9a0f2d5e37d428c28862a50c))
* **pr-tracking:** keep unavailable Git out of missing-branch errors ([b1ee8b3](https://github.com/ScriptedAlchemy/tracedecay/commit/b1ee8b30f32c4694ff8f69390a379ce5ef628fa8))
* **privacy:** keep Session path locators out of the entropy heuristic ([4af0655](https://github.com/ScriptedAlchemy/tracedecay/commit/4af0655a009c352e76281a5f031afdc65154c697))
* **query:** admit the identifier a query of words spells ([d026957](https://github.com/ScriptedAlchemy/tracedecay/commit/d026957b12c7c9f31834e2150400c58c9500cc3a))
* **query:** weight exact matches by literal specificity ([8f73a7f](https://github.com/ScriptedAlchemy/tracedecay/commit/8f73a7fae972409656c61425eca697d1e2fd55b9))
* **release:** hold the npm SDK publish when a stable target fails ([d040d7a](https://github.com/ScriptedAlchemy/tracedecay/commit/d040d7a2aaa5a8766a0b48b77ed30a14debf4ed4))
* **release:** retry Bazel fetches and publish only whole releases ([f7ade45](https://github.com/ScriptedAlchemy/tracedecay/commit/f7ade45ad7af62b3b4ad419ee4ac46fca032063a))
* **release:** retry Bazel fetches and publish only whole releases ([bc250e5](https://github.com/ScriptedAlchemy/tracedecay/commit/bc250e51219ab04ee6ddf2b862fef526651b3116)), closes [#3756](https://github.com/ScriptedAlchemy/tracedecay/issues/3756)
* **remote:** admit offline capture once the authority is unreachable ([74cc245](https://github.com/ScriptedAlchemy/tracedecay/commit/74cc24552f49bf42b1003de8890fcd8f33980cc5))
* **remote:** adopt the restarted runtime binding on node stores ([47a56ea](https://github.com/ScriptedAlchemy/tracedecay/commit/47a56ea2bf3ca26d27a5a2ce735cf0e3c1c7e0eb))
* **remote:** answer a replay of a refused frame with its finding ([c61b8f7](https://github.com/ScriptedAlchemy/tracedecay/commit/c61b8f702ba4110f163304d14027348cd8396e69))
* **remote:** answer a replay of a refused frame with its stored finding ([977ca1e](https://github.com/ScriptedAlchemy/tracedecay/commit/977ca1e7bc03dc5f0dfac4caa648aedb488b50a3))
* **remote:** answer a replay of an acknowledged frame with its receipt ([f70cda1](https://github.com/ScriptedAlchemy/tracedecay/commit/f70cda1946627708ca6cafe9cc6867e83163e3e9))
* **remote:** answer a replay of an acknowledged frame with its receipt ([80c5a84](https://github.com/ScriptedAlchemy/tracedecay/commit/80c5a84e390a9d30512a443a87fdf19bf8a3e959))
* **remote:** keep serving node stores after a daemon restart ([84c847b](https://github.com/ScriptedAlchemy/tracedecay/commit/84c847b7393e0d0ea4db0b5353c508f9997bd85f))
* **remote:** name the promoted node's credential after failover ([1ac0894](https://github.com/ScriptedAlchemy/tracedecay/commit/1ac08949a336b5b16ec66c0dd7411c6e6ee0118f))
* **remote:** promote only a node that can serve as the authority ([bf3db1a](https://github.com/ScriptedAlchemy/tracedecay/commit/bf3db1a22ac05f31a8183319e2af87ae518c4383))
* **remote:** promote only a node that can serve authority ([cea1231](https://github.com/ScriptedAlchemy/tracedecay/commit/cea123124f5f5dbf3ed19cc60aef1974fd7b0e67))
* **remote:** publish the query policy with the writer authority ([66e9270](https://github.com/ScriptedAlchemy/tracedecay/commit/66e92706165be3a420425558b42e83dc0ba4c706)), closes [#3764](https://github.com/ScriptedAlchemy/tracedecay/issues/3764)
* **remote:** read replayed observations under the writer fence ([05ec28c](https://github.com/ScriptedAlchemy/tracedecay/commit/05ec28cad111d54345c2516afe04b4314a3c276f)), closes [#3764](https://github.com/ScriptedAlchemy/tracedecay/issues/3764)
* **remote:** record an unreachable authority on the joined node store ([9c3c2cb](https://github.com/ScriptedAlchemy/tracedecay/commit/9c3c2cb7d5e8014d27acb6abde3917b73616cca7))
* **remote:** reject a frame the project store refuses ([d33ea2d](https://github.com/ScriptedAlchemy/tracedecay/commit/d33ea2dba1a3e133875fcdcd32a547e2384278f5))
* **remote:** reject a frame the project store refuses ([06cc69e](https://github.com/ScriptedAlchemy/tracedecay/commit/06cc69eb9930076151245ed7ef8764d213fa3b7f))
* **remote:** release a replay attempt a terminal transition closed ([abd3ae1](https://github.com/ScriptedAlchemy/tracedecay/commit/abd3ae1c0e4122702fb44880ca0ffbaf39cca6fe))
* **remote:** release a replay attempt a terminal transition closed ([65b6a77](https://github.com/ScriptedAlchemy/tracedecay/commit/65b6a77a12f35755d9f76068b91653a135719445))
* **remote:** replay and query drained frames; qualify [#3656](https://github.com/ScriptedAlchemy/tracedecay/issues/3656) journeys ([41caae0](https://github.com/ScriptedAlchemy/tracedecay/commit/41caae00426d6bdbf757178f0109515d0dc4a6f1))
* **remote:** report the status authority in protocol envelopes ([f3097e4](https://github.com/ScriptedAlchemy/tracedecay/commit/f3097e4f52a1521355ce7fa8791118020fdf7dac))
* **remote:** report the status authority in protocol envelopes ([0c94eb7](https://github.com/ScriptedAlchemy/tracedecay/commit/0c94eb72484de0cd5520aac6095af907b3239d42))
* **remote:** serve queries after an authority restart ([4524aa2](https://github.com/ScriptedAlchemy/tracedecay/commit/4524aa20807a08efcb4d2fa7d39cd835b6905dee))
* **remote:** spend a revoked node's unredeemed enrollment grants ([6ec7205](https://github.com/ScriptedAlchemy/tracedecay/commit/6ec72057acc635ab62da8a0de1ae8adb965a6e8b))
* **remote:** spend a revoked node's unredeemed enrollment grants ([5d22564](https://github.com/ScriptedAlchemy/tracedecay/commit/5d2256434926c52ada225977d4a0dcd2accb6d57))
* **remote:** stop counting revoked enrollments as configured ([66f4eea](https://github.com/ScriptedAlchemy/tracedecay/commit/66f4eea2138aa2d78dfa91902445da7f5a8b12a7))
* **remote:** store a missing query policy on an exact writer republish ([ce069a0](https://github.com/ScriptedAlchemy/tracedecay/commit/ce069a0c599f150a6d267e1dd3be18f3785ba9db)), closes [#3764](https://github.com/ScriptedAlchemy/tracedecay/issues/3764)
* **remote:** type concealed and foreign-Brain refusals ([07d7468](https://github.com/ScriptedAlchemy/tracedecay/commit/07d746877096f9af51a156a3fe662b47547d0a91))
* **remote:** type concealed and foreign-Brain refusals ([8a97be2](https://github.com/ScriptedAlchemy/tracedecay/commit/8a97be254a884fb52776d9aa99f5e9fa0aff0740))
* **retention:** keep the short cadence after consuming a replay release ([fce04ea](https://github.com/ScriptedAlchemy/tracedecay/commit/fce04ea8817a04caedf535a403b6a58afa7a936f))
* **retention:** keep the short cadence after consuming a replay release ([85afdcb](https://github.com/ScriptedAlchemy/tracedecay/commit/85afdcb45637d89d8ba5aea2d128a8984ff5dc02))
* **runtime-core:** allow expect in native test-helper waits ([a7b3105](https://github.com/ScriptedAlchemy/tracedecay/commit/a7b310574cc98f373a38f11cb7cc10c0f147bcd4))
* **runtime-core:** bound a queued git discovery helper by its deadline ([9e50953](https://github.com/ScriptedAlchemy/tracedecay/commit/9e50953bbd5ac6abd4d37c0bf55b9f7e3e58d002))
* **runtime-core:** evict the least recently used topology, not all ([18cd9cb](https://github.com/ScriptedAlchemy/tracedecay/commit/18cd9cbbbe285ec457c981e5db060816b3b2d8ad))
* **runtime-core:** stop losing memory-graph reconciliation wakeups ([c9f04d7](https://github.com/ScriptedAlchemy/tracedecay/commit/c9f04d76847f095abcff9d6788571e013345637d))
* **runtime-core:** stop losing memory-graph reconciliation wakeups ([b5284e6](https://github.com/ScriptedAlchemy/tracedecay/commit/b5284e63baaf511cde60d417155e21edd31ac713))
* **runtime:** keep Asupersync telemetry out of the daemon log ([2b1d359](https://github.com/ScriptedAlchemy/tracedecay/commit/2b1d35987bfc4d1fc4ec773c67cf235a668d5001))
* **runtime:** keep native blocking work out of the caller's region ([1e80dd6](https://github.com/ScriptedAlchemy/tracedecay/commit/1e80dd6aa090b16ccc7b5d021f5e368e22a31954))
* **runtime:** keep native storage gates Send and settlement owned ([1cdf94b](https://github.com/ScriptedAlchemy/tracedecay/commit/1cdf94bebc091de1606f7c73860ecd3c6aa316f6))
* **runtime:** let health probes wait out sibling health-lane reads ([8d75c84](https://github.com/ScriptedAlchemy/tracedecay/commit/8d75c84f5e2d2c5bc730b88f15d354092eb03e60))
* **runtime:** settle shutdown closes without fencing the task owner ([06b0465](https://github.com/ScriptedAlchemy/tracedecay/commit/06b04655c60f3239716c14f750a3ca6ac8cd2a8f))
* **rusqlite-runtime:** carry the commit frontier into a newer epoch ([6e8cc18](https://github.com/ScriptedAlchemy/tracedecay/commit/6e8cc189c704b0fb3d61045365a8847c07f4a719))
* **scout:** reject model refinements that invent code tokens ([0db5166](https://github.com/ScriptedAlchemy/tracedecay/commit/0db516611b1c399baa9ac720614dc4c909729c24))
* **scout:** reject model refinements that invent code tokens ([aea3485](https://github.com/ScriptedAlchemy/tracedecay/commit/aea34855cb79d9a559dba986457d3238bcbdb6aa)), closes [#3655](https://github.com/ScriptedAlchemy/tracedecay/issues/3655)
* **scout:** send the model only the deterministically selected candidate ([71c97dd](https://github.com/ScriptedAlchemy/tracedecay/commit/71c97dd473e1c6df750ec2bac973c355b5b7af1c))
* **scout:** send the model only the deterministically selected candidate ([02729e4](https://github.com/ScriptedAlchemy/tracedecay/commit/02729e49653933146ec4596193a9960bd77c2d14)), closes [#3655](https://github.com/ScriptedAlchemy/tracedecay/issues/3655)
* **scripts:** accept bare tool payloads in the context meter client ([d7bcc8d](https://github.com/ScriptedAlchemy/tracedecay/commit/d7bcc8dceb411dc52f345a588c55a9b608777c35))
* **scripts:** accept typed refusals as perf-gate daemon readiness ([33229b6](https://github.com/ScriptedAlchemy/tracedecay/commit/33229b65db4f84efead0518f647fd072e1ef1d7b))
* **scripts:** match perf-gate to the current tool envelopes ([2ec994a](https://github.com/ScriptedAlchemy/tracedecay/commit/2ec994a03e1e7eed14bf12c92db041997d009542))
* **scripts:** repair perf-gate against the current daemon ([3f587ae](https://github.com/ScriptedAlchemy/tracedecay/commit/3f587ae0174e680cd84b92830ee423229a4b971c))
* **serve:** flag repeated queries by question, not by shared arguments ([76e1f7e](https://github.com/ScriptedAlchemy/tracedecay/commit/76e1f7e4675b8cbd67475d8d5b33dd73f3d1fa57))
* **serve:** flag repeated queries by question, not shared arguments ([6fd9cd3](https://github.com/ScriptedAlchemy/tracedecay/commit/6fd9cd36d4b4461ae59e5dc33e265098141c0496))
* **session-runtime:** wait on the idle event in wait_profile_idle ([ba01f1c](https://github.com/ScriptedAlchemy/tracedecay/commit/ba01f1c3c81dbb6ada9ed03019e990854bc1f4c8))
* **session-temporal-store:** pin root-scope browse to occurrence order ([f085a07](https://github.com/ScriptedAlchemy/tracedecay/commit/f085a07a271107116f598c43290660be750dd9a5))
* **session-temporal-store:** pin root-scope browse to occurrence order ([eda5dab](https://github.com/ScriptedAlchemy/tracedecay/commit/eda5dab88a4ac748f9af28f1f66aa2b3f2259be2))
* **session-temporal:** pin the root browse to the occurrence index ([dc9e45f](https://github.com/ScriptedAlchemy/tracedecay/commit/dc9e45f94439ed6bf961aa8df2a617248d9eb79d))
* **sessions:** skip a vanished Codex rollout instead of replaying it ([1b3a17f](https://github.com/ScriptedAlchemy/tracedecay/commit/1b3a17f5bdff3fec72e1e7cedbccad42569de54d))
* **sessions:** stop retrying vanished Codex rollouts and path redaction ([57d0000](https://github.com/ScriptedAlchemy/tracedecay/commit/57d000018fc70079a5a31bc28f77ae9aea01b725))
* **store-runtime:** await the mounted owner before code graph self-heal ([b04fd1f](https://github.com/ScriptedAlchemy/tracedecay/commit/b04fd1f7b30fb61347c665df7f26b27c75f0893d))
* **temporal-query:** shorten overfull pages instead of refusing them ([92c66bb](https://github.com/ScriptedAlchemy/tracedecay/commit/92c66bb3676d8998ba4452a0517329e26c0a3b6c))
* **test:** gate cancellation socket probe on CLI reap ([51c4533](https://github.com/ScriptedAlchemy/tracedecay/commit/51c45332a7d3ebb9fb1804516224c6331958e472))
* **test:** gate cancellation socket probe on CLI reap ([caf1e50](https://github.com/ScriptedAlchemy/tracedecay/commit/caf1e50fea6090ce7ea937ae7f2dd937eee6b85c))
* **test:** list full tool schemas in the MCP tool sweep ([971f953](https://github.com/ScriptedAlchemy/tracedecay/commit/971f953222972318d81cde10bb27bed3f6d5ff19))
* **work:** box the large guided-job variants for clippy ([400b582](https://github.com/ScriptedAlchemy/tracedecay/commit/400b5826028373971bae6a924b7611ca66d09c2e))
* **work:** enforce the route max_concurrency at attempt admission ([29e1182](https://github.com/ScriptedAlchemy/tracedecay/commit/29e1182b23a2a1e349fb67c099519207c80f79f6))
* **work:** enforce the route max_concurrency at attempt admission ([71c32ab](https://github.com/ScriptedAlchemy/tracedecay/commit/71c32ab1303eac898f9bc5b38353664527d43588))
* **work:** name the empty sets in the guided task draft ([1451ce4](https://github.com/ScriptedAlchemy/tracedecay/commit/1451ce4229721af3b8bbc093c4ae7181b78f0b7e))
* **work:** refuse an attempt outside its run's admitted placement root ([5681904](https://github.com/ScriptedAlchemy/tracedecay/commit/568190484f53a1a32ca71fb67e252cb7347f8ed8))
* **work:** refuse an attempt outside its run's admitted placement root ([8534c18](https://github.com/ScriptedAlchemy/tracedecay/commit/8534c18c87f7c37839ee2b668b85b8e37ea3e86e))
* **work:** start guided attempts in their admitted placement root ([d28a4f8](https://github.com/ScriptedAlchemy/tracedecay/commit/d28a4f86f534ca4f225223b16d159ce70614e92c))


### Performance Improvements

* **private-fs:** fsync a durable batch's members concurrently ([1184ffb](https://github.com/ScriptedAlchemy/tracedecay/commit/1184ffbd7099053fbc7b7ddcf1afedcbc5c60807))
* **private-fs:** fsync a durable batch's members concurrently ([d1083aa](https://github.com/ScriptedAlchemy/tracedecay/commit/d1083aad0d647b333e3c5f90b8a5084902a2eecc))
* **scripts:** load sessions concurrently in the unused-context meter ([158a5a0](https://github.com/ScriptedAlchemy/tracedecay/commit/158a5a0f47dacba30df918736a6d87684352ad8a))

## [1.0.0-beta.86](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.85...v1.0.0-beta.86) (2026-10-12)


### Bug Fixes

* **configuration:** write revision projections and reject malformed stored plans ([055922b](https://github.com/ScriptedAlchemy/tracedecay/commit/055922b7955352e22712cc0cec3fc2caa22334db))
* **daemon:** stop replay consumers after cancelled project opens ([a023651](https://github.com/ScriptedAlchemy/tracedecay/commit/a0236512f856dfe65542ac3de3e6af8ccc40d9a5))
* **sessions:** retain queued refresh requests across interrupted rekeys ([b0fa8fe](https://github.com/ScriptedAlchemy/tracedecay/commit/b0fa8fe018b5d6dc2f59a72c5961b14ebd5c1f44))
* **storage:** derive read coverage from durable commit watermarks ([da0bf01](https://github.com/ScriptedAlchemy/tracedecay/commit/da0bf01cfb31856b6f12cb9349df1121dfb9425f))
* **storage:** reject inbox effects the repository cannot apply ([2e90fb4](https://github.com/ScriptedAlchemy/tracedecay/commit/2e90fb42f3a885a85e5657b5a4797b5925e28860))

* **configuration:** share receipt SQL and outbox lifecycle ([9c9b339](https://github.com/ScriptedAlchemy/tracedecay/commit/9c9b3397dd52928108fff6f334ed7290fb81511d))
* **configuration:** share receipt SQL and outbox lifecycle ([7ee6faa](https://github.com/ScriptedAlchemy/tracedecay/commit/7ee6faa7bce0aa0dd23624e58f738e750b85758a))
* **configuration:** validate receipt bindings across writers ([9bce658](https://github.com/ScriptedAlchemy/tracedecay/commit/9bce6587db3e435660ed1ae877931978ff9a9b50))
* **edits:** retain move inverse during prepared recovery ([05a2a59](https://github.com/ScriptedAlchemy/tracedecay/commit/05a2a59a19df00d884cf1e247f1c08c927519383))
* **graph:** reuse rename preview sources and stop cancelled walks ([6da1ed9](https://github.com/ScriptedAlchemy/tracedecay/commit/6da1ed97abb58edc752e1e3c894696dae0588f51))
* **graph:** reuse rename preview sources and stop cancelled walks ([41298cb](https://github.com/ScriptedAlchemy/tracedecay/commit/41298cbabe4af588a93444a9d12bd25596c724f8))
* **graph:** share one test classification across health reports ([dec2281](https://github.com/ScriptedAlchemy/tracedecay/commit/dec2281bad4473cf3bc716a5fca006402ffc25ca))
* **graph:** share one test classification across health reports ([b9a826d](https://github.com/ScriptedAlchemy/tracedecay/commit/b9a826dfecc12932ad71eb88ec4ef0008efb56c4))
* **hooks:** release settled Hook V2 ledgers at the open bound ([e8977ee](https://github.com/ScriptedAlchemy/tracedecay/commit/e8977eef1011d34c4f045d4a6b245923a7ef889c))
* **hooks:** release settled Hook V2 ledgers at the open bound ([32f91dc](https://github.com/ScriptedAlchemy/tracedecay/commit/32f91dc3c1c3748b2e45dc12a8074fe3d6d5c8de)), closes [#3534](https://github.com/ScriptedAlchemy/tracedecay/issues/3534)
* **session-runtime:** keep refresh supervisors owned past dropped drains ([f38a487](https://github.com/ScriptedAlchemy/tracedecay/commit/f38a487da00cf08301d69000a728b2b7dc50be13))
* **session-runtime:** keep refresh supervisors owned past dropped drains ([6ea2fe3](https://github.com/ScriptedAlchemy/tracedecay/commit/6ea2fe31500b5afc250e35fab7a8ccc5fdd15b04))
* **source-edit:** retain MoveSymbol rollback material on roll-forward ([57ff4c4](https://github.com/ScriptedAlchemy/tracedecay/commit/57ff4c4eddc81500d0b48bbe690cba04a923eb9f))
* **source-edit:** retain MoveSymbol rollback material on roll-forward ([cef18bc](https://github.com/ScriptedAlchemy/tracedecay/commit/cef18bcacd1da19a462c7f79c895a823c3dd027d))


### Performance Improvements

* **session-temporal:** batch record copy hydration per session group ([bf90d5c](https://github.com/ScriptedAlchemy/tracedecay/commit/bf90d5c306483717478d28fda5627fcf9fdde1c7))
* **session-temporal:** batch record copy hydration per session group ([4c82edc](https://github.com/ScriptedAlchemy/tracedecay/commit/4c82edc89503984e54797fe10f321a5a3384a423)), closes [#3532](https://github.com/ScriptedAlchemy/tracedecay/issues/3532)

## [1.0.0-beta.85](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.84...v1.0.0-beta.85) (2026-10-11)


### Bug Fixes

* **index:** carry unchanged parent files on cold increment ([5deddaa](https://github.com/ScriptedAlchemy/tracedecay/commit/5deddaae97ff3f985b3e839a35a35b76e1a73422))
* **index:** carry unchanged parent files on cold increment ([a4f7273](https://github.com/ScriptedAlchemy/tracedecay/commit/a4f7273d35cb5592f6a4a08e708e332219378f24)), closes [#3492](https://github.com/ScriptedAlchemy/tracedecay/issues/3492)
* **index:** import SanitizedCodeFileV1 for parent carry ([690d24c](https://github.com/ScriptedAlchemy/tracedecay/commit/690d24c4cf69695ca35d2dcdc998ac884428f894))
* **primitives:** validate operation identity before admission ([352ee38](https://github.com/ScriptedAlchemy/tracedecay/commit/352ee3875fa35dd9795becb857a6a542ade94ab2))
* **primitives:** validate operation identity before admission ([9bc050c](https://github.com/ScriptedAlchemy/tracedecay/commit/9bc050ca94cb3df3914d51ea2e58d1173dd5e205))
* **query:** follow runfile symlinks in the index-bench walk ([1fdba2c](https://github.com/ScriptedAlchemy/tracedecay/commit/1fdba2cc4349f741b8fca5e4baa19e8634b4b5d4))
* **source:** reject incomplete UTF-16 code units ([7a5ffb3](https://github.com/ScriptedAlchemy/tracedecay/commit/7a5ffb3a775ec9f610d611045835c055b97cb6e1))
* **source:** reject incomplete UTF-16 code units ([70dbda2](https://github.com/ScriptedAlchemy/tracedecay/commit/70dbda26df712e0d3d3fe01478a98cb4b82b0d5a))

## [1.0.0-beta.84](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.83...v1.0.0-beta.84) (2026-10-11)

### Features

* **mcp:** keep every tool callable with stubbed deferred schemas ([8f55196](https://github.com/ScriptedAlchemy/tracedecay/commit/8f55196c308a06dceceacd10384359a460666f7f))
* **search:** trim weak ranked tails only when bytes are saved ([fac68aa](https://github.com/ScriptedAlchemy/tracedecay/commit/fac68aabc8405983afe86c47041026b1b2a99fe9))
* **serve:** hint when a tool call nearly repeats a recent one ([7ff5299](https://github.com/ScriptedAlchemy/tracedecay/commit/7ff5299234197a2ca804dab2b6a4cae77a5c47ec))
* **serve:** point repeated identical reads at the earlier result ([574a9ab](https://github.com/ScriptedAlchemy/tracedecay/commit/574a9ab2b1bdbc4f6e71a21946eb2a7c74f5d109))

### Bug Fixes

* **analytics:** report absent tool context coverage ([e6a13bc](https://github.com/ScriptedAlchemy/tracedecay/commit/e6a13bc115b4d6a833843e23129958b8b1bbd009))
* **code-index:** route structural ops through the language registry ([d2a3b1e](https://github.com/ScriptedAlchemy/tracedecay/commit/d2a3b1e895f4ef9c4f8d3a636efdf3732ed44417))
* **code-index:** wait out store readers during text projection ([#3417](https://github.com/ScriptedAlchemy/tracedecay/issues/3417)) ([e13d696](https://github.com/ScriptedAlchemy/tracedecay/commit/e13d696a4c917784cc9d4cf1e60704c185b2e70d))
* **context:** keep code previews on whole block boundaries ([#3418](https://github.com/ScriptedAlchemy/tracedecay/issues/3418)) ([fb13c61](https://github.com/ScriptedAlchemy/tracedecay/commit/fb13c61b3eaa4c88761e06a5042fa391fae1a8bb))
* **context:** serve whole declarations from body windows ([#3421](https://github.com/ScriptedAlchemy/tracedecay/issues/3421)) ([773e755](https://github.com/ScriptedAlchemy/tracedecay/commit/773e7558a2c50930864c760950a6add21578f211))
* **context:** serve whole declarations under their own node ([b3ba8c3](https://github.com/ScriptedAlchemy/tracedecay/commit/b3ba8c392a7fecf729a63080c0fba79facd21dd3))
* **context:** withhold unattested partial declarations ([ab9f94b](https://github.com/ScriptedAlchemy/tracedecay/commit/ab9f94b5d34d8c6e7f5b25d78c03cc7a896acc4d))
* **discovery:** resolve proxy tools and family references ([c805dcc](https://github.com/ScriptedAlchemy/tracedecay/commit/c805dcc38e257d47400a3e839993db5233feac50))
* **exact-sql:** establish leases before answering callers ([504047d](https://github.com/ScriptedAlchemy/tracedecay/commit/504047d28ca20b5ce229afb05d2c58fe1fa06931))
* **graph:** retain catalogs across admitted reads ([#3438](https://github.com/ScriptedAlchemy/tracedecay/issues/3438)) ([c2f4da7](https://github.com/ScriptedAlchemy/tracedecay/commit/c2f4da77b37d9de0081433d4de68afe6b75b9e34))
* **index:** set untrusted-ctime mtimes with write attributes ([7d61e2d](https://github.com/ScriptedAlchemy/tracedecay/commit/7d61e2d47cac341369b54612fad0b4091f33c6a7)), closes [#3347](https://github.com/ScriptedAlchemy/tracedecay/issues/3347)
* **lcm:** preserve typed authority and distinct session omissions ([4b7992c](https://github.com/ScriptedAlchemy/tracedecay/commit/4b7992cefde4c6146e693fb6aa12e6b3841d47e5))
* **lcm:** report unpublished transcript messages ([#3420](https://github.com/ScriptedAlchemy/tracedecay/issues/3420)) ([d97a700](https://github.com/ScriptedAlchemy/tracedecay/commit/d97a7004b4aeccf74389ccbde1834d90c9c55cf8))
* **mcp:** negotiate protocol on raw initialize answers ([#3430](https://github.com/ScriptedAlchemy/tracedecay/issues/3430)) ([3d94742](https://github.com/ScriptedAlchemy/tracedecay/commit/3d947425dd9fcad531b342257be2496bf4952d72))
* **mcp:** price both footer sides in bytes/4 ([#3414](https://github.com/ScriptedAlchemy/tracedecay/issues/3414)) ([77baa9f](https://github.com/ScriptedAlchemy/tracedecay/commit/77baa9f602efe8371de482b1d785858ee1b07ea4))
* **output:** preserve whole symbol bodies in human previews ([#3425](https://github.com/ScriptedAlchemy/tracedecay/issues/3425)) ([c0c25d3](https://github.com/ScriptedAlchemy/tracedecay/commit/c0c25d3ff019132ef1f23a1ce9c42d1e4cef4f13))
* **remote:** preserve schema read failures as SQL errors ([42e5200](https://github.com/ScriptedAlchemy/tracedecay/commit/42e520064744000c6e7115ada0c02a27b224686c))
* **rusqlite-runtime:** admit conflicts after reply settlement ([#3423](https://github.com/ScriptedAlchemy/tracedecay/issues/3423)) ([d9daac1](https://github.com/ScriptedAlchemy/tracedecay/commit/d9daac1f16acc5bb75c239b8191dea870e4c7bc1))
* **rusqlite-runtime:** settle deferred snapshot ends before reuse ([#3424](https://github.com/ScriptedAlchemy/tracedecay/issues/3424)) ([90c6f1b](https://github.com/ScriptedAlchemy/tracedecay/commit/90c6f1bf28373d318c86f772f9ad109a7c26a693))
* **rusqlite-runtime:** wait for idle readers to release memory ([2c8f69d](https://github.com/ScriptedAlchemy/tracedecay/commit/2c8f69dee89845552c6655057eccb88593d398fa))
* **search:** restore ranked tails before replaying measurements ([43da558](https://github.com/ScriptedAlchemy/tracedecay/commit/43da558d7c64ef22fc38cc8296ace2c1cb1308d2))
* **session:** name blockers and stop corrupt projection retries ([#3415](https://github.com/ScriptedAlchemy/tracedecay/issues/3415)) ([d5c4292](https://github.com/ScriptedAlchemy/tracedecay/commit/d5c4292c692c9712ef59110de2360ddb455f455a))
* **session:** re-read the source cursor after an exact duplicate ([61a5fd5](https://github.com/ScriptedAlchemy/tracedecay/commit/61a5fd5643cd7fad992037440f1a842d8979d71d))
* **session:** run refused history pass under its granted permit ([08426f8](https://github.com/ScriptedAlchemy/tracedecay/commit/08426f8dc60a13be4c99632c174f0420b933ba31))
* **test:** declare plugin agents as mcp_suite runfiles ([f38d7d5](https://github.com/ScriptedAlchemy/tracedecay/commit/f38d7d5544d90fa60614821ce11361d15bd426bb))
* **work:** kill attempt providers when their daemon dies ([b90cbaf](https://github.com/ScriptedAlchemy/tracedecay/commit/b90cbaf5e8e1511c74b9cf3011d3e27f18cb92ad))
* **writer:** test batch dwell with a paused clock ([a028623](https://github.com/ScriptedAlchemy/tracedecay/commit/a028623ec05fc418282a558f9eb630515408587d))

### Performance Improvements

* **memory:** skip vectors for lexically ineligible facts ([fa4fc74](https://github.com/ScriptedAlchemy/tracedecay/commit/fa4fc74f16744d4330d72fc3d6f982fe8a2f892c))
* **session-temporal:** group refresh writes per drain ([e53eadb](https://github.com/ScriptedAlchemy/tracedecay/commit/e53eadb1f731400b602a0c8bae02aa2a6303244a))

## [Unreleased]

### Bug Fixes

* **index:** release a parked worktree's seated decode once a running owner pass settles instead of holding it for the idle window ([#3347](https://github.com/ScriptedAlchemy/tracedecay/issues/3347))
* **sessions:** return a finished Codex turn without waiting for a descendant that escaped the tree kill and still holds the app-server's stdout ([#3347](https://github.com/ScriptedAlchemy/tracedecay/issues/3347))
* **test:** set untrusted-ctime fixture mtimes with `fs::set_times` so Windows `SetFileTime` receives `FILE_WRITE_ATTRIBUTES` ([#3347](https://github.com/ScriptedAlchemy/tracedecay/issues/3347))
* **session:** name each provider's historical ingest blocker instead of the first retryable failure in rotation ([#3393](https://github.com/ScriptedAlchemy/tracedecay/issues/3393))
* **session:** classify SQLITE_CORRUPT / SQLITE_NOTADB as blocked `projection_store_corrupt` instead of retrying a malformed page ([#3393](https://github.com/ScriptedAlchemy/tracedecay/issues/3393))
* **session:** log the source chain on projection drain warnings so the journal names the real stall ([#3393](https://github.com/ScriptedAlchemy/tracedecay/issues/3393))

## [1.0.0-beta.83](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.82...v1.0.0-beta.83) (2026-10-11)


### Features

* **mcp:** default `tracedecay serve` lists a 17-tool core set plus `tracedecay_tool_search` (no stubs); search ranks exact names first, loads matches with `list_changed`, and returns full schemas in the result text. `--claude-code-tool-search` (or `TRACEDECAY_MCP_CLAUDE_CODE_TOOL_SEARCH`) serves the full catalog with `_meta["anthropic/alwaysLoad"]` on the core tools for Claude Code native tool search. Drop that flag under `ANTHROPIC_BASE_URL` proxies, Foundry, or `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS` ([#3383](https://github.com/ScriptedAlchemy/tracedecay/issues/3383)) ([978f3c5](https://github.com/ScriptedAlchemy/tracedecay/commit/978f3c51619d040f1b8015ac2c5ab061d706746a)), closes [#3374](https://github.com/ScriptedAlchemy/tracedecay/issues/3374)
* **scripts:** count same-tool unused-context rerequests ([46235d5](https://github.com/ScriptedAlchemy/tracedecay/commit/46235d5f9233c10e1587f27ef1372ef1af6b6f68))
* **scripts:** measure unused tool context from stored sessions ([adc1e93](https://github.com/ScriptedAlchemy/tracedecay/commit/adc1e93dd3ee19da27f655fbdb99d12d481cde08))
* **scripts:** report unused-context token coverage ([2c8bfd7](https://github.com/ScriptedAlchemy/tracedecay/commit/2c8bfd7307118b9b7f543f8093d749cd3a915613))
* **sessions:** measure unused returned tool context from stored history ([#3385](https://github.com/ScriptedAlchemy/tracedecay/issues/3385)) ([133155e](https://github.com/ScriptedAlchemy/tracedecay/commit/133155e03a988adc7a3213cf7fd1ea822187f4d8)), refs [#3372](https://github.com/ScriptedAlchemy/tracedecay/issues/3372)


### Bug Fixes

* **bazel:** resolve npm packages from the canonical pnpm lockfile ([#3392](https://github.com/ScriptedAlchemy/tracedecay/issues/3392)) ([3f5884f](https://github.com/ScriptedAlchemy/tracedecay/commit/3f5884f45de97d7e8adacf1ae1b02784eb146224))
* **ci:** exclude GitHub's squash reference from header length ([#3391](https://github.com/ScriptedAlchemy/tracedecay/issues/3391)) ([3eeb33f](https://github.com/ScriptedAlchemy/tracedecay/commit/3eeb33ff1df3a2598f397d74a4cb310770f8aa30))
* **cli:** bound every upgrade release read by one deadline ([4951dba](https://github.com/ScriptedAlchemy/tracedecay/commit/4951dba51c40f72c128986409c941409ab9238ab))
* **cli:** give explicit upgrade lookups their own GitHub deadline so a 1s advisory budget cannot fail `tracedecay upgrade` ([#3377](https://github.com/ScriptedAlchemy/tracedecay/issues/3377)) ([74c0c78](https://github.com/ScriptedAlchemy/tracedecay/commit/74c0c78da99684b19beedb9cb80de8716282768a)), closes [#3371](https://github.com/ScriptedAlchemy/tracedecay/issues/3371)
* **context:** hydrate symbols from search when catalog warms ([#3388](https://github.com/ScriptedAlchemy/tracedecay/issues/3388)) ([ed2f69f](https://github.com/ScriptedAlchemy/tracedecay/commit/ed2f69f74be2dc687805cd6747839532e3d3c968))
* **context:** serve all code from attested windows ([d46a402](https://github.com/ScriptedAlchemy/tracedecay/commit/d46a402e2c4140426555b3671f4c5e0c8a445501))
* **daemon:** retire idle projects and fail stalled status ([#3389](https://github.com/ScriptedAlchemy/tracedecay/issues/3389)) ([aacebae](https://github.com/ScriptedAlchemy/tracedecay/commit/aacebaed6a815a154409d1af04525c45ccb6f3b3))
* **daemon:** treat launchd xpcproxy as pending startup ([#3384](https://github.com/ScriptedAlchemy/tracedecay/issues/3384)) ([0c57e3a](https://github.com/ScriptedAlchemy/tracedecay/commit/0c57e3a5aa7cbb4f94fe233dd3df979eb99908e9)), closes [#3370](https://github.com/ScriptedAlchemy/tracedecay/issues/3370)
* **daemon:** treat launchd xpcproxy spawn as pending startup ([#3382](https://github.com/ScriptedAlchemy/tracedecay/issues/3382)) ([cdba048](https://github.com/ScriptedAlchemy/tracedecay/commit/cdba0480abc1bcb48f8080d4bafaa7a2b87681d6)), refs [#3370](https://github.com/ScriptedAlchemy/tracedecay/issues/3370)
* **deps:** align Bazel pnpm and cargo config with 12.11.2 ([04fe7f7](https://github.com/ScriptedAlchemy/tracedecay/commit/04fe7f7bf5669cb40c1e78dbbef99fe6ab516971))
* **index:** skip empty or comment-only Python clone-body spans so one stub cannot fail chunk identity and park the worktree ([#3405](https://github.com/ScriptedAlchemy/tracedecay/issues/3405)) ([3023c19](https://github.com/ScriptedAlchemy/tracedecay/commit/3023c1909ccc3dbbbb5647aee13b9de82237221d)), closes [#3401](https://github.com/ScriptedAlchemy/tracedecay/issues/3401)
* **git:** bind flagged worktree bytes and bound snapshot git ([56751eb](https://github.com/ScriptedAlchemy/tracedecay/commit/56751eb5650712470d5db8de58d1c09008b2483b))
* **git:** bind worktree mode when filemode is false ([a03dba6](https://github.com/ScriptedAlchemy/tracedecay/commit/a03dba6d2b40088e677249ea069e9a9ab35d97d8))
* **git:** bound remaining snapshot git calls and file reads ([ea7de90](https://github.com/ScriptedAlchemy/tracedecay/commit/ea7de90e8f1d7c21a998d0c2c66d9a44df81b208))
* **git:** bound snapshot status by the request bounds ([0693865](https://github.com/ScriptedAlchemy/tracedecay/commit/0693865cd8e4d7d2cb740139794abbed136de101))
* **git:** capture exact snapshots within request bounds ([#3364](https://github.com/ScriptedAlchemy/tracedecay/issues/3364)) ([2e6159f](https://github.com/ScriptedAlchemy/tracedecay/commit/2e6159f06411cefe7711b26a14c3bc452eb9dcf8)), closes [#3360](https://github.com/ScriptedAlchemy/tracedecay/issues/3360)
* **git:** clone hunks cancel token before snapshot ([aa86814](https://github.com/ScriptedAlchemy/tracedecay/commit/aa8681452c1dfca360236927573f49c0834f31c5))
* **git:** keep unbudgeted snapshots off request read limits ([744899c](https://github.com/ScriptedAlchemy/tracedecay/commit/744899cb4ad6f039b2dbdb775d68c2ef768c5f56))
* **git:** preserve raw snapshots with bounded parallel reads ([844ba9d](https://github.com/ScriptedAlchemy/tracedecay/commit/844ba9d01cb8a06bcbc65bf1aa5c6fce6883c1f0))
* **git:** read growing snapshot files in whole chunks ([87a3cc4](https://github.com/ScriptedAlchemy/tracedecay/commit/87a3cc49daebf75eb0065e6107484eaa9fd0e204))
* **git:** settle hunks snapshot without full-tree reads ([d693298](https://github.com/ScriptedAlchemy/tracedecay/commit/d693298adf35e96c6bb35d499ebed81d4f4eab8c))
* **git:** use Duration::from_hours for write Git deadline ([f590e77](https://github.com/ScriptedAlchemy/tracedecay/commit/f590e773a3b0af6b3fb30cbd9b852f3189a11349))
* **grep:** admit foreground scans under background work ([#3381](https://github.com/ScriptedAlchemy/tracedecay/issues/3381)) ([7cc225e](https://github.com/ScriptedAlchemy/tracedecay/commit/7cc225ed12531d0ca0f0abaf9c59e4b4600fc752)), closes [#3359](https://github.com/ScriptedAlchemy/tracedecay/issues/3359)
* **index:** collect interactive heaps and isolate standalone scans ([2af4f27](https://github.com/ScriptedAlchemy/tracedecay/commit/2af4f27e4b655b20be598f0ce336b321d1d988bb))
* **index:** publish parked state after residency cleanup ([705796f](https://github.com/ScriptedAlchemy/tracedecay/commit/705796f2462d19b68c2a976e2c760dd8a4470764))
* **index:** restore cancellable background CPU permit ([#3404](https://github.com/ScriptedAlchemy/tracedecay/issues/3404)) ([321753d](https://github.com/ScriptedAlchemy/tracedecay/commit/321753d5bc5365174aff68c7a42f5c1bab3746b9))
* **mcp:** await retained workers before cancellation replies ([57dd756](https://github.com/ScriptedAlchemy/tracedecay/commit/57dd7568db74905c641997e1ac7cd6cb85eedf24))
* **mcp:** bound cancelled settlement by the request deadline ([b8ce2fb](https://github.com/ScriptedAlchemy/tracedecay/commit/b8ce2fb401b5b9f4d66d067a01293419ba0d4948))
* **mcp:** forward cancellation to the running broker request ([9055e46](https://github.com/ScriptedAlchemy/tracedecay/commit/9055e46c08c5e76b8c966f5f26cdf7c8bf990724))
* **scripts:** count after-cut as 0 for calls with no rerequest ([8768792](https://github.com/ScriptedAlchemy/tracedecay/commit/87687925b3374fc4462615f184eaba47fece4d9a))
* **scripts:** count unused-context bytes from physical lines ([73b49aa](https://github.com/ScriptedAlchemy/tracedecay/commit/73b49aa26845d43c712995ed26b90fb725d40d78))
* **scripts:** keep unused-context totals when a tool scored nothing ([eadf1bc](https://github.com/ScriptedAlchemy/tracedecay/commit/eadf1bc15522206af5c70e01ec84dd65009d0d29))
* **scripts:** score each unused-context result from its fact ([b7ad8ab](https://github.com/ScriptedAlchemy/tracedecay/commit/b7ad8ab47b769c6af38bc0ad5a85bc6bb8b352e9))
* **scripts:** use stored tokens and null for failed counts ([ece888e](https://github.com/ScriptedAlchemy/tracedecay/commit/ece888ea77b630c073dd603518b89ba0fa17a49d))
* **session:** report HistoricalRetry from `lcm_load_session` while a foreign provider cursor is retrying, instead of a bare TemporalStoreUnavailable; skip Claude workflow `journal.jsonl` during historical catch-up so real session transcripts occupy the source window; OpenCode snapshot records carry a content-derived generation and the batch generation folds database write state, so in-place row edits re-project ([#3399](https://github.com/ScriptedAlchemy/tracedecay/issues/3399)) ([09515cc](https://github.com/ScriptedAlchemy/tracedecay/commit/09515cc21139bff9a9bc55085576f47c908730b3)), refs [#3393](https://github.com/ScriptedAlchemy/tracedecay/issues/3393)
* **sessions:** record a real `o200k_base` `token_count` and a `cut` marker on stored `tool_result` facts at ingest; `source_read` no longer writes chars/4 ([#3400](https://github.com/ScriptedAlchemy/tracedecay/issues/3400)) ([71a4606](https://github.com/ScriptedAlchemy/tracedecay/commit/71a46069d5dfdaabd120e6a271cf61de197479cd)), closes [#3397](https://github.com/ScriptedAlchemy/tracedecay/issues/3397)
* **status:** serve the published core during host admission ([b393beb](https://github.com/ScriptedAlchemy/tracedecay/commit/b393beba41a952c0684cc361fdb4e7dfb99d076e))
* **storage:** return inserted IDs from the inserting statement with `INSERT ... RETURNING` and delete the shared last-insert-ID API, so a caller can no longer read another write's ID or one left by a rolled-back write; count in-flight reader opens against the background lease ceiling so parallel background opens cannot take the foreground reader reservation ([#3403](https://github.com/ScriptedAlchemy/tracedecay/issues/3403)) ([8bc04c9](https://github.com/ScriptedAlchemy/tracedecay/commit/8bc04c939a4fcefd9cf44d10211e32b880063f3c))


### Performance Improvements

* **ci:** split cli and code-index off workspace-a ([#3395](https://github.com/ScriptedAlchemy/tracedecay/issues/3395)) ([52c4b72](https://github.com/ScriptedAlchemy/tracedecay/commit/52c4b72b245370be8e042df03a4a08e78a782b1d))
* **index:** release the seated decode, interactive catalog, and graph engine when a worktree parks; a first catalog warm that finishes after park retries that graph release without a cadence wake; `code_graph_serving` reports `warming` while the released owners are absent and the next graph read reseats them ([#3333](https://github.com/ScriptedAlchemy/tracedecay/issues/3333)) ([650e0f7](https://github.com/ScriptedAlchemy/tracedecay/commit/650e0f7c1e0d334001b779c913723d1538f0267f)), refs [#3328](https://github.com/ScriptedAlchemy/tracedecay/issues/3328)


### Reverts

* **sessions:** drop the unused-context admin command ([8c09e4b](https://github.com/ScriptedAlchemy/tracedecay/commit/8c09e4bd5a7202b9ef9cce2f994102c418eea1f7))

## [1.0.0-beta.82](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.81...v1.0.0-beta.82) (2026-10-10)


### Bug Fixes

* **ci:** type source_role defaults and pin extractor v21 ([#3363](https://github.com/ScriptedAlchemy/tracedecay/issues/3363)) ([73883d8](https://github.com/ScriptedAlchemy/tracedecay/commit/73883d80b503bd704fbdcba89128a252b24baac8))
* **graph:** publish digest in-place and stop refused warming ([#3343](https://github.com/ScriptedAlchemy/tracedecay/issues/3343)) ([1a9f61e](https://github.com/ScriptedAlchemy/tracedecay/commit/1a9f61e75c0c906c0081633fdeceb9ec101b8474))
* **grep:** prune scopes and batch admitted source reads ([#3365](https://github.com/ScriptedAlchemy/tracedecay/issues/3365)) ([1f9758e](https://github.com/ScriptedAlchemy/tracedecay/commit/1f9758e0fdea9221d1c8be483a7f02af77b51e1d))
* **search:** keep name-whitelisted routes scoring symbols ([#3361](https://github.com/ScriptedAlchemy/tracedecay/issues/3361)) ([72bd91f](https://github.com/ScriptedAlchemy/tracedecay/commit/72bd91fba7f14bbb425aa67f3dd183ffb0ae2922))
* **search:** recover labeled needs on own-symbol definition ranking ([#3355](https://github.com/ScriptedAlchemy/tracedecay/issues/3355)) ([7245fe6](https://github.com/ScriptedAlchemy/tracedecay/commit/7245fe6e9cb7d41e47f71156dda31010995cfea5))
* Windows mcp template paths and cancel-before-park ([#3350](https://github.com/ScriptedAlchemy/tracedecay/issues/3350)) ([ea789c6](https://github.com/ScriptedAlchemy/tracedecay/commit/ea789c683640552c05d3c27c814950b3fd1b717e))


### Performance Improvements

* **ci:** three-way workspace shards + single disk-cache family ([#3337](https://github.com/ScriptedAlchemy/tracedecay/issues/3337)) ([4b800ff](https://github.com/ScriptedAlchemy/tracedecay/commit/4b800ff6b880e1f7a75869ef9bdd26a203760a54))

## [1.0.0-beta.81](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.80...v1.0.0-beta.81) (2026-10-10)


### Bug Fixes

* **schema:** honor retired source records in projection audits ([#3352](https://github.com/ScriptedAlchemy/tracedecay/issues/3352)) ([fc542d2](https://github.com/ScriptedAlchemy/tracedecay/commit/fc542d298be5e283ba19a0daec9ffbc6988702e8))
* **search:** require own-symbol evidence for definition priority ([#3356](https://github.com/ScriptedAlchemy/tracedecay/issues/3356)) ([a376a13](https://github.com/ScriptedAlchemy/tracedecay/commit/a376a13e963834e6e0e5ed0aafc819cdf866b102))

## [1.0.0-beta.80](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.79...v1.0.0-beta.80) (2026-10-10)


### Bug Fixes

* **http:** retain socket deadlines across interruptions ([#3346](https://github.com/ScriptedAlchemy/tracedecay/issues/3346)) ([cc93661](https://github.com/ScriptedAlchemy/tracedecay/commit/cc936612d21ecf4ca05e905663efde6729f74637))
* **index:** reject non-callable Rust struct targets ([#3345](https://github.com/ScriptedAlchemy/tracedecay/issues/3345)) ([c016bd0](https://github.com/ScriptedAlchemy/tracedecay/commit/c016bd0643297b3b2c616c450d02fd96d024f9f6))
* **mcp:** carry cancellation into the files resource ([#3340](https://github.com/ScriptedAlchemy/tracedecay/issues/3340)) ([cb3745a](https://github.com/ScriptedAlchemy/tracedecay/commit/cb3745af24acadaf48ef99657b294492c6076501))
* **search:** rank production definitions above test files ([#3335](https://github.com/ScriptedAlchemy/tracedecay/issues/3335)) ([701cd79](https://github.com/ScriptedAlchemy/tracedecay/commit/701cd79c27f1483ec490404c641fa20d821365bf))
* **test:** resume interrupted socket waits in ureq agents ([#3344](https://github.com/ScriptedAlchemy/tracedecay/issues/3344)) ([eec4e3e](https://github.com/ScriptedAlchemy/tracedecay/commit/eec4e3e26e61a6b5a10ffc95d7ab9d1e1c1ffbf6))

## [1.0.0-beta.79](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.78...v1.0.0-beta.79) (2026-10-10)


### Bug Fixes

* **callers:** keep import and new sites instead of empty complete ([#3315](https://github.com/ScriptedAlchemy/tracedecay/issues/3315)) ([2daa526](https://github.com/ScriptedAlchemy/tracedecay/commit/2daa526befdabfc3574e3bc6f047a60c7e0ec85b))
* **ci:** restore denied search and hermetic graph truth ([#3330](https://github.com/ScriptedAlchemy/tracedecay/issues/3330)) ([c918cb6](https://github.com/ScriptedAlchemy/tracedecay/commit/c918cb67801356bb3cb206af34436235bf967096))
* **cli:** flush complete tool JSON without truncation ([#3334](https://github.com/ScriptedAlchemy/tracedecay/issues/3334)) ([116df04](https://github.com/ScriptedAlchemy/tracedecay/commit/116df04102139b7b2d8de5820d7b2b800e177a77))
* **cli:** init returns a typed not-ready receipt ([#3310](https://github.com/ScriptedAlchemy/tracedecay/issues/3310)) ([80457b5](https://github.com/ScriptedAlchemy/tracedecay/commit/80457b5240be9ce933b3bf98578747af6b50fc9a))
* **dashboard:** report indexed-symbol denominator on search miss ([#3321](https://github.com/ScriptedAlchemy/tracedecay/issues/3321)) ([39cb343](https://github.com/ScriptedAlchemy/tracedecay/commit/39cb343c77ca7e6f03137d8623de7fc53889e091))
* **mcp:** admit verified files on tracedecay://files ([#3331](https://github.com/ScriptedAlchemy/tracedecay/issues/3331)) ([31008ff](https://github.com/ScriptedAlchemy/tracedecay/commit/31008ff4582c8074c2499e2600b4a2fe87ca64a6))
* **test:** use advertised inputs in tool sweep journeys ([#3326](https://github.com/ScriptedAlchemy/tracedecay/issues/3326)) ([8f868cb](https://github.com/ScriptedAlchemy/tracedecay/commit/8f868cb08889db0e699963bcd9997e77e2adc126))


### Performance Improvements

* **ci:** overlap workspace tests and warm their disk cache ([#3323](https://github.com/ScriptedAlchemy/tracedecay/issues/3323)) ([6c72cd2](https://github.com/ScriptedAlchemy/tracedecay/commit/6c72cd221c361b2e36b3db73d45bbde5827d02ea))
* **index:** assign audit source ownership once per package ([#3322](https://github.com/ScriptedAlchemy/tracedecay/issues/3322)) ([fb5f5c3](https://github.com/ScriptedAlchemy/tracedecay/commit/fb5f5c3c1d6e95bae051e2b42497ff6d28dea157))

## [1.0.0-beta.78](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.77...v1.0.0-beta.78) (2026-10-10)


### Bug Fixes

* **cli:** report daemon readiness through the status exit code ([#3317](https://github.com/ScriptedAlchemy/tracedecay/issues/3317)) ([4561a09](https://github.com/ScriptedAlchemy/tracedecay/commit/4561a09be3b9cd023923ca5ebe2bf19c2bb3722b))
* **daemon:** fail closed without a systemd user bus ([#3316](https://github.com/ScriptedAlchemy/tracedecay/issues/3316)) ([19f93ed](https://github.com/ScriptedAlchemy/tracedecay/commit/19f93ed62b3a181ed6923b42d4908ea6a6bb649a))
* **daemon:** preserve launchd stopping state during updates ([#3320](https://github.com/ScriptedAlchemy/tracedecay/issues/3320)) ([1315bea](https://github.com/ScriptedAlchemy/tracedecay/commit/1315bea99e86817f35c8ec73ecc5ddca9e293b06))
* **dashboard:** fail closed on ambient launch and wrong-project search ([#3309](https://github.com/ScriptedAlchemy/tracedecay/issues/3309)) ([d154f30](https://github.com/ScriptedAlchemy/tracedecay/commit/d154f309cc6a94400e5b68a1036ee7de49bd87bd))
* **extraction:** emit symbols for CommonJS module.exports ([#3308](https://github.com/ScriptedAlchemy/tracedecay/issues/3308)) ([657eae6](https://github.com/ScriptedAlchemy/tracedecay/commit/657eae6948a1a6350d73e089c82f7a1c27419112))
* **release:** use BFD for ARM Linux binary links ([#3314](https://github.com/ScriptedAlchemy/tracedecay/issues/3314)) ([79b1279](https://github.com/ScriptedAlchemy/tracedecay/commit/79b12797b4338bcc2ba9f160a4373b6c1e2f05ad))
* **sessions:** type empty search source vs query miss ([#3311](https://github.com/ScriptedAlchemy/tracedecay/issues/3311)) ([17c342e](https://github.com/ScriptedAlchemy/tracedecay/commit/17c342ebaf2aaa069cabba5d88e1794668ddcbb6))
* **tool-sweep:** recognize owner side effect classes ([#3300](https://github.com/ScriptedAlchemy/tracedecay/issues/3300)) ([34e94c9](https://github.com/ScriptedAlchemy/tracedecay/commit/34e94c9b4052d80c4900c44323810771234cfc48))
* **windows:** unblock WAL checkpoint drain and crate_universe regen on Windows ([#3298](https://github.com/ScriptedAlchemy/tracedecay/issues/3298)) ([15661d0](https://github.com/ScriptedAlchemy/tracedecay/commit/15661d05d250c80195efefb2ecf0658853589590))


### Performance Improvements

* **sessions:** offload historical ingest off Tokio workers ([#3294](https://github.com/ScriptedAlchemy/tracedecay/issues/3294)) ([cba2358](https://github.com/ScriptedAlchemy/tracedecay/commit/cba2358c1fe60e641557bae096399fde1e9c13d1))
* **token-counting:** share fallible compressed vocabulary loading ([#3293](https://github.com/ScriptedAlchemy/tracedecay/issues/3293)) ([d762170](https://github.com/ScriptedAlchemy/tracedecay/commit/d762170e8e4f2c0422991208387876855264a5a8))

## [1.0.0-beta.77](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.76...v1.0.0-beta.77) (2026-10-10)


### Bug Fixes

* **chatgpt:** pin browser targets for reproducible bundles ([#3220](https://github.com/ScriptedAlchemy/tracedecay/issues/3220)) ([ef2d835](https://github.com/ScriptedAlchemy/tracedecay/commit/ef2d835e7fbd971b5ea78495dda8de192a1d3034))
* **ci:** finish master snapshot so tip cancels do not erase signal ([#3283](https://github.com/ScriptedAlchemy/tracedecay/issues/3283)) ([62393a9](https://github.com/ScriptedAlchemy/tracedecay/commit/62393a9ce7be9c19e83b5e8644bb92aaa35a7ffd))
* **ci:** repair release Clippy failures ([#3267](https://github.com/ScriptedAlchemy/tracedecay/issues/3267)) ([74f966b](https://github.com/ScriptedAlchemy/tracedecay/commit/74f966b3c54ba145bf9838494a2f36b52efdb17c))
* **cli:** preserve search errors and verify catalog equivalence ([6ad01f7](https://github.com/ScriptedAlchemy/tracedecay/commit/6ad01f703703441692389b6247f25d7ca14d6143))
* **daemon:** box overlapping project-open mount futures ([8bfdaad](https://github.com/ScriptedAlchemy/tracedecay/commit/8bfdaadd29ad56d852932d6124bfcdbab27b3352))
* **daemon:** cancel HTTP mount with its project owner ([db9648c](https://github.com/ScriptedAlchemy/tracedecay/commit/db9648c188f09093d6820867caf38f1fcf2a5ff7))
* **dashboard:** distinguish stored and transcript message counts ([#3218](https://github.com/ScriptedAlchemy/tracedecay/issues/3218)) ([83d2c1a](https://github.com/ScriptedAlchemy/tracedecay/commit/83d2c1af54abe2b8ad1aba8aa722fc4e5a11da3c))
* **deps:** align jsdom locks and Bazel Node runtime ([8bf77c0](https://github.com/ScriptedAlchemy/tracedecay/commit/8bf77c056b991a8f24953c798124fc2cb6cc7279))
* **deps:** align pnpm bootstrap lock and Bazel toolchain ([070e6f7](https://github.com/ScriptedAlchemy/tracedecay/commit/070e6f7a283ead8c8dab99b22cd0f7af53ba8738))
* **deps:** complete native TypeScript compatibility ([#3229](https://github.com/ScriptedAlchemy/tracedecay/issues/3229)) ([4a2e16f](https://github.com/ScriptedAlchemy/tracedecay/commit/4a2e16fca0465a89d09ac8bd3600f7eb3fbf5f01))
* **deps:** synchronize Playwright workspace locks ([91b73ad](https://github.com/ScriptedAlchemy/tracedecay/commit/91b73ad339096c7f94f4916785b1a55be7b8c06d))
* **deps:** update dependency lucide-react to v1 ([#3248](https://github.com/ScriptedAlchemy/tracedecay/issues/3248)) ([3b2f497](https://github.com/ScriptedAlchemy/tracedecay/commit/3b2f497d7ef77cb0bed6fcdf7d10e8b54416f53b))
* **deps:** update dependency react-router to v8 ([#3254](https://github.com/ScriptedAlchemy/tracedecay/issues/3254)) ([3ca47af](https://github.com/ScriptedAlchemy/tracedecay/commit/3ca47af51b8d07dff23fa1067e0d86a532dd8d06))
* **deps:** update dependency three to ^0.186.0 ([f3da840](https://github.com/ScriptedAlchemy/tracedecay/commit/f3da840cece4f6e8f8bd9478b6a80084eb24c164))
* **deps:** update dependency zod to v4 ([#3255](https://github.com/ScriptedAlchemy/tracedecay/issues/3255)) ([9242c49](https://github.com/ScriptedAlchemy/tracedecay/commit/9242c49e506cd956447306ee26bd1a0b78e32e07))
* **doctor:** pass health snapshot by the query trait ([abc4bbf](https://github.com/ScriptedAlchemy/tracedecay/commit/abc4bbfd13426e7e63e07ce562ac944f4d86c12b))
* **graph-db:** recheck sealed store inside staging snapshot gate ([#3287](https://github.com/ScriptedAlchemy/tracedecay/issues/3287)) ([821c9a0](https://github.com/ScriptedAlchemy/tracedecay/commit/821c9a01359dff64729488c726d718ca74f245ae))
* **graph-db:** serve sealed reads off publication snapshot gate ([#3282](https://github.com/ScriptedAlchemy/tracedecay/issues/3282)) ([befd98d](https://github.com/ScriptedAlchemy/tracedecay/commit/befd98d3f4d5b480e41cde04e4d97e46119d8e8f))
* **hosts:** unblock fresh stores and rooted folders on Windows ([#3257](https://github.com/ScriptedAlchemy/tracedecay/issues/3257)) ([2b36fc6](https://github.com/ScriptedAlchemy/tracedecay/commit/2b36fc6929f19531fb7c94e09693cad168314bcb))
* **lcm:** hydrate description previews from canonical content ([#3268](https://github.com/ScriptedAlchemy/tracedecay/issues/3268)) ([5710b1a](https://github.com/ScriptedAlchemy/tracedecay/commit/5710b1aa4151d5c44b848a43b83baf6b1832c1fc))
* **memory:** idle-release graph catalogs after 10 min ([df702c9](https://github.com/ScriptedAlchemy/tracedecay/commit/df702c9c26c87db565d5b1a3b11b5d6c2804df7f))
* **memory:** release idle graph catalogs ([6e29386](https://github.com/ScriptedAlchemy/tracedecay/commit/6e293863d1ba7f2e0794d4978d4fce45edbc1c1b))
* **memory:** sample macOS RSS and drop idle ingest pages ([0836416](https://github.com/ScriptedAlchemy/tracedecay/commit/0836416ff2217b5f306985d7074ae3f5467ddd63))
* **memory:** sample macOS RSS and drop idle JSONL pages ([4479556](https://github.com/ScriptedAlchemy/tracedecay/commit/4479556ff8c667f3569f024afa16bc1003bf1898))
* **memory:** treat VecDeque page eviction as Option ([db522d2](https://github.com/ScriptedAlchemy/tracedecay/commit/db522d203ba0415de5b32b618ef271b3f53c5b24))
* **memory:** use supported macOS task memory bindings ([0c2016e](https://github.com/ScriptedAlchemy/tracedecay/commit/0c2016e5d9988440284c8b72ff3af558478a5bd3))
* **memory:** use supported macOS task memory bindings ([7b3ad70](https://github.com/ScriptedAlchemy/tracedecay/commit/7b3ad70a19e38c34d4b2036c24ee7c24c6581616))
* **memory:** use supported macOS task memory bindings ([#3252](https://github.com/ScriptedAlchemy/tracedecay/issues/3252)) ([ad4c777](https://github.com/ScriptedAlchemy/tracedecay/commit/ad4c777c4a919b0b32184cb0fbad5e5079dac49f))
* **project:** cfg-gate unused dashboard asset import ([#3296](https://github.com/ScriptedAlchemy/tracedecay/issues/3296)) ([e587cec](https://github.com/ScriptedAlchemy/tracedecay/commit/e587cec9d623afe6574e1cd5ac80eee3044c32c6))
* **recovery:** make profile wipes reliable under active hooks ([#3209](https://github.com/ScriptedAlchemy/tracedecay/issues/3209)) ([c789d86](https://github.com/ScriptedAlchemy/tracedecay/commit/c789d8611266ea42a03419ac2bbeef7dfcefc56c))
* **runtime:** bound timeline joins and stabilize cancellation test ([a3c6670](https://github.com/ScriptedAlchemy/tracedecay/commit/a3c66708a0c858e7681946d77d8e25406785f6f9))
* **rusqlite:** mark writer worker mut for schema flag ([7d255f6](https://github.com/ScriptedAlchemy/tracedecay/commit/7d255f6fb9d1618963fa599e2123eae3f798d003))
* **rusqlite:** treat rolled-back ledger DDL as empty tables ([#3284](https://github.com/ScriptedAlchemy/tracedecay/issues/3284)) ([e3e58d0](https://github.com/ScriptedAlchemy/tracedecay/commit/e3e58d09aa39b82f46e92bb510f17843dcd12169))
* **sessions:** retain scoped terminal source failures ([7f1648d](https://github.com/ScriptedAlchemy/tracedecay/commit/7f1648d604739abc3d689f7c900cee4dbea92219))
* **sessions:** skip unchanged terminal catch-up sources ([3c0d348](https://github.com/ScriptedAlchemy/tracedecay/commit/3c0d3486256f049113048a22cf37bd0bcb82e631))
* **sessions:** skip unchanged terminal catch-up sources ([b1ff46d](https://github.com/ScriptedAlchemy/tracedecay/commit/b1ff46daa0baf945e7e263b65a5790859b4778ed))
* **sqlite:** never wait or checkpoint on snapshot reads ([dcf39e2](https://github.com/ScriptedAlchemy/tracedecay/commit/dcf39e2c8857a56b957d2ee6a1ece4fd7371bc7d))
* **sqlite:** never wait or checkpoint on snapshot reads ([ff0a534](https://github.com/ScriptedAlchemy/tracedecay/commit/ff0a534331b5d40488b282588b9d77ab3c976492))
* **storage:** cap user-sessions index text and report it ([013ec3f](https://github.com/ScriptedAlchemy/tracedecay/commit/013ec3fbe4e6d1e8c185e692dc0160c627c778a5))
* **storage:** cap user-sessions index text and report it ([83fe933](https://github.com/ScriptedAlchemy/tracedecay/commit/83fe933044561bb74203dbb5e804db0431a31f07))
* **storage:** preserve replay of uncapped occurrence rows ([#3246](https://github.com/ScriptedAlchemy/tracedecay/issues/3246)) ([ba33b47](https://github.com/ScriptedAlchemy/tracedecay/commit/ba33b477c8abe3eff689dddf73f84c57e70f4910))
* **storage:** preserve schema admission before ledger creation ([#3275](https://github.com/ScriptedAlchemy/tracedecay/issues/3275)) ([a0b3e2d](https://github.com/ScriptedAlchemy/tracedecay/commit/a0b3e2d6afd38143ce9ca9a866e1918511693f3e))
* **store:** admit fresh stores with runtime writer metadata ([#3253](https://github.com/ScriptedAlchemy/tracedecay/issues/3253)) ([2257cd0](https://github.com/ScriptedAlchemy/tracedecay/commit/2257cd0d8ea84210fc1095f4a4f47193e7e325b6))
* **store:** advance body compaction across unchanged rows ([860c283](https://github.com/ScriptedAlchemy/tracedecay/commit/860c283f106d1533a47202b5abbf24b612b02cd0))
* **store:** compile CAS hydrate on rebuild activate ([7bcd7b2](https://github.com/ScriptedAlchemy/tracedecay/commit/7bcd7b2e576f3df91cf45b26d5c36694b06d7bf8))
* **store:** distinguish body references from provider metadata ([3dd8ea7](https://github.com/ScriptedAlchemy/tracedecay/commit/3dd8ea72b2f0a2554bbb5418b294b55e56848eab))
* **store:** drop unsized compact executor bounds ([a2dfdf2](https://github.com/ScriptedAlchemy/tracedecay/commit/a2dfdf22e30a421ca27417498fa16eb50d2d1339))
* **store:** hydrate canonical bodies before semantic filtering ([70bcc52](https://github.com/ScriptedAlchemy/tracedecay/commit/70bcc5211e52248cac8486ffc0c040a90bcd5bc1))
* **store:** hydrate canonical projection authority reads ([c45eb33](https://github.com/ScriptedAlchemy/tracedecay/commit/c45eb33aeddf850730a2a3d5b1c82ba7f79416ee))
* **store:** hydrate observation JSON on activate ([def00b7](https://github.com/ScriptedAlchemy/tracedecay/commit/def00b7924053fcaea585d859f5c01171de26062))
* **store:** hydrate readers and batch historical body compaction ([7d62bc9](https://github.com/ScriptedAlchemy/tracedecay/commit/7d62bc97130cdb921c5a2286cc9bea8425843c57))
* **store:** hydrate slim observation JSON on read ([1d63f81](https://github.com/ScriptedAlchemy/tracedecay/commit/1d63f81965984662c29c0b7ac8f6c6d237ef7cd7))
* **store:** ignore writer ledger in workflow inspect ([b68758d](https://github.com/ScriptedAlchemy/tracedecay/commit/b68758d28405db19df99009ca4c42feee58dfc3f))
* **store:** ignore writer ledger in workflow inspect ([ffe82f6](https://github.com/ScriptedAlchemy/tracedecay/commit/ffe82f690db885611748a0192393c61111105909))
* **store:** ignore writer ledger when judging a fresh store ([cb00a3a](https://github.com/ScriptedAlchemy/tracedecay/commit/cb00a3a13dbba971ac1fe63b56d95290839dc2de))
* **store:** ignore writer ledger when judging a fresh store ([00d2837](https://github.com/ScriptedAlchemy/tracedecay/commit/00d28374c64946432a3a1ee92f4d6d5232ba4fa7))
* **store:** preserve canonical-body read error causes ([4820ff2](https://github.com/ScriptedAlchemy/tracedecay/commit/4820ff20571fd38e9d2ae98148dbe74472b03af7))
* **store:** preserve shipped body refs and hydrate LCM reads ([550309a](https://github.com/ScriptedAlchemy/tracedecay/commit/550309a4027c2cc16eceb2d386ab48123d37e703))
* **store:** read canonical bodies through every lookup path ([614b981](https://github.com/ScriptedAlchemy/tracedecay/commit/614b98106e4f0ab989f39f48927612104f0c5101))
* **store:** read canonical bodies through every lookup path ([7ba8525](https://github.com/ScriptedAlchemy/tracedecay/commit/7ba852596321931fad3d8ec6170d916f86d39605))
* **store:** read canonical bodies through every lookup path ([6af797d](https://github.com/ScriptedAlchemy/tracedecay/commit/6af797df2bd1991714021d230bfab5fc5ebbb4cd))
* **store:** refuse fresh admission over retained writer receipts ([#3256](https://github.com/ScriptedAlchemy/tracedecay/issues/3256)) ([bb6df12](https://github.com/ScriptedAlchemy/tracedecay/commit/bb6df12640ec8c11e5cf6d192ef79169a2641751))
* **store:** restore full canonical bodies in message reads ([3c1c4e2](https://github.com/ScriptedAlchemy/tracedecay/commit/3c1c4e27b0c4dc1d12fbc71d269855ab7fe5d469))
* **store:** verify canonical bodies before limits and recognition ([f4c69cf](https://github.com/ScriptedAlchemy/tracedecay/commit/f4c69cfa8275ff2f63b1c7b25e6cc1719874d709))
* **timeline:** bound participant joins to admitted candidates ([d19318a](https://github.com/ScriptedAlchemy/tracedecay/commit/d19318a53c0796bf69ab3ef26fdc6440be83d876))


### Performance Improvements

* **build:** cut Clippy and shipped-CLI compile cost ([#3288](https://github.com/ScriptedAlchemy/tracedecay/issues/3288)) ([01012f2](https://github.com/ScriptedAlchemy/tracedecay/commit/01012f29dfae4e3c466e36b640b308d5a948de13))
* **build:** drop duplicate rustix 0.38 via crossterm 0.29 ([5fe5052](https://github.com/ScriptedAlchemy/tracedecay/commit/5fe50528b317bb6fa5f380994be1adc127e6c61d))
* **build:** drop duplicate rustix 0.38 via crossterm 0.29 ([fe7fd01](https://github.com/ScriptedAlchemy/tracedecay/commit/fe7fd017cbb05a6750bc069f13299e8b48ce0d56))
* **ci:** cancel superseded master runs in concurrency group ([#3274](https://github.com/ScriptedAlchemy/tracedecay/issues/3274)) ([ed2249c](https://github.com/ScriptedAlchemy/tracedecay/commit/ed2249c8d9e83489d19f68fb0b7f750fbc841407))
* **ci:** run feature gates on the warm x86 pnpm cache ([5c959ce](https://github.com/ScriptedAlchemy/tracedecay/commit/5c959ce92f32ccd4fb2a88417f5951e5033d8206))
* **ci:** run feature gates on the warm x86 pnpm cache ([6caf5d2](https://github.com/ScriptedAlchemy/tracedecay/commit/6caf5d2acaac2f865c258850c0a2fa052f24be9d))
* **cli:** prune list walks and skip default size ([29963d8](https://github.com/ScriptedAlchemy/tracedecay/commit/29963d8ffd389d1b6dd456d2244ca11c6ab5bcec))
* **cli:** prune list walks and skip default size ([307b906](https://github.com/ScriptedAlchemy/tracedecay/commit/307b906813bc0cd1f1d7267190e14054fd0d39df))
* **cli:** skip eager init on one-shot clients ([4bd17ee](https://github.com/ScriptedAlchemy/tracedecay/commit/4bd17eead992df8284cd6311889bd2da0a603b45))
* **cli:** skip eager init on one-shot clients ([73c71f9](https://github.com/ScriptedAlchemy/tracedecay/commit/73c71f93beeb2179e220f2ef7ed78e9e8a5bd589))
* **cli:** skip MCP catalog on tool search ([4ac57de](https://github.com/ScriptedAlchemy/tracedecay/commit/4ac57de2c1047fa234b6f60359b644a3a4ed579d))
* **cli:** skip MCP catalog on tool search ([f7cc8e3](https://github.com/ScriptedAlchemy/tracedecay/commit/f7cc8e3077ce5f5d8e0b41a3f751f2f6d19df118))
* **code-index:** stop catalog name search at the page window ([#3290](https://github.com/ScriptedAlchemy/tracedecay/issues/3290)) ([4ddc495](https://github.com/ScriptedAlchemy/tracedecay/commit/4ddc495fa29e74fb12f37c39ee202977b5e2d75f))
* **daemon:** overlap HTTP mount with project-open owners ([fd801c4](https://github.com/ScriptedAlchemy/tracedecay/commit/fd801c42de69c002ab09459cf65d8e3aa98c4844))
* **daemon:** overlap HTTP mount with project-open owners ([08d5534](https://github.com/ScriptedAlchemy/tracedecay/commit/08d5534dac6ca03cec9f695176f3ea3f251abe2d))
* **dashboard:** gzip-embed compressible dashboard assets ([#3285](https://github.com/ScriptedAlchemy/tracedecay/issues/3285)) ([030336f](https://github.com/ScriptedAlchemy/tracedecay/commit/030336f257ee3a809a641fea5e2f2760c6a48422))
* **dashboard:** ship only o200k_base tiktoken vocabulary ([#3272](https://github.com/ScriptedAlchemy/tracedecay/issues/3272)) ([4e22a60](https://github.com/ScriptedAlchemy/tracedecay/commit/4e22a60543c68f57b98d8361b366408b2d8a0429))
* **doctor:** run checks concurrently without DB waits ([0f6cf15](https://github.com/ScriptedAlchemy/tracedecay/commit/0f6cf15cc5ae1cc128405eaa40630ae46c235c76))
* **doctor:** run checks concurrently without DB waits ([58cbb26](https://github.com/ScriptedAlchemy/tracedecay/commit/58cbb261b0d9c2941b8e705dd4aaf3c00fd3879e))
* **extraction:** register only enabled tree-sitter grammars ([#3270](https://github.com/ScriptedAlchemy/tracedecay/issues/3270)) ([a29933f](https://github.com/ScriptedAlchemy/tracedecay/commit/a29933faa2598716ec2b3de87289aba4c31b52f1))
* **hosts:** gzip-embed explorer and cursor extension assets ([#3273](https://github.com/ScriptedAlchemy/tracedecay/issues/3273)) ([829bf3e](https://github.com/ScriptedAlchemy/tracedecay/commit/829bf3ee5ab3a8218a7dac46ce304b3ae53ab9db))
* **lcm:** index empty-query timeline occurrence browse ([#3281](https://github.com/ScriptedAlchemy/tracedecay/issues/3281)) ([060510b](https://github.com/ScriptedAlchemy/tracedecay/commit/060510b88ea5a6d7479c3ff7cede358a4a030c4c))
* **rusqlite:** cache ledger SQL and drop hot-path DDL ([ca63648](https://github.com/ScriptedAlchemy/tracedecay/commit/ca636484f26fa2d0a7b1ac2574b8f68538b1b844))
* **rusqlite:** cache ledger SQL and drop hot-path DDL ([0a4b83c](https://github.com/ScriptedAlchemy/tracedecay/commit/0a4b83c51ab35b0ba1dea43ccce0b3f8e63cff49))
* **store:** keep LCM placeholder on snippet budget ([5e261b4](https://github.com/ScriptedAlchemy/tracedecay/commit/5e261b4bad5b7356f3954899115ab56effb29fc2))
* **store:** store session bodies once ([9a3ae72](https://github.com/ScriptedAlchemy/tracedecay/commit/9a3ae72472ae972840a3dd8b667344074a46f2c3))
* **store:** store session bodies once, keep LCM placeholder on snippet budget ([fe9ff30](https://github.com/ScriptedAlchemy/tracedecay/commit/fe9ff305fa1e67589f97ed7c9f2756d3cb3135ee))
* **test:** batch large-history fixture writes ([#3277](https://github.com/ScriptedAlchemy/tracedecay/issues/3277)) ([5fa6642](https://github.com/ScriptedAlchemy/tracedecay/commit/5fa6642511489732767962ff7fd28c0d52c56415))

## [1.0.0-beta.76](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.75...v1.0.0-beta.76) (2026-10-08)


### Bug Fixes

* **observability:** keep aborted coverage failed closed ([8c2d8fc](https://github.com/ScriptedAlchemy/tracedecay/commit/8c2d8fcc334bd87f244b84b4e32d760d1f19ad1c))
* **observability:** keep terminal writes before maintenance ([af903db](https://github.com/ScriptedAlchemy/tracedecay/commit/af903db8e8bcec4a45970bda62683385b8c79906))
* **observability:** recover joined owners on mount demand ([adfc517](https://github.com/ScriptedAlchemy/tracedecay/commit/adfc5175c53c6d97abfeadff867ec6845f483a93))
* **observability:** retain durable terminal coverage proof ([b4d17d9](https://github.com/ScriptedAlchemy/tracedecay/commit/b4d17d9a4c9f06836a0fe32ac2848a57a1d96e3f))
* **observability:** reuse final write settlement on shutdown ([75ae3c5](https://github.com/ScriptedAlchemy/tracedecay/commit/75ae3c502f8a4a8285f22a4c2506f07b21c40569))
* **observability:** settle retired owners and batch writes ([97491c3](https://github.com/ScriptedAlchemy/tracedecay/commit/97491c3131c04094ac3bbb3248aaadc093624077))
* **observability:** settle retired owners and batch writes ([1ff4b39](https://github.com/ScriptedAlchemy/tracedecay/commit/1ff4b393c84978a4cf90fa4ceb17ff321b038c1f))

## [1.0.0-beta.75](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.74...v1.0.0-beta.75) (2026-10-08)


### Bug Fixes

* **code-index:** preserve freshness during attribution preparation ([594eef0](https://github.com/ScriptedAlchemy/tracedecay/commit/594eef0cc42bc0300eb11b47d88fb110cd907380))
* **dashboard:** label project identity aliases accurately ([744225d](https://github.com/ScriptedAlchemy/tracedecay/commit/744225d9395e5173e5654ca8498f2c12681a8906))
* **feedback:** prepare attribution under retained workers ([231b23b](https://github.com/ScriptedAlchemy/tracedecay/commit/231b23b9489f860503b759b0e074a97a49ab0f78))
* **feedback:** prepare cold attribution in retained workers ([827f593](https://github.com/ScriptedAlchemy/tracedecay/commit/827f593a1a7b7d2aacb419f3211510c6451df1ea))
* **feedback:** yield attribution to source changes ([9c2b525](https://github.com/ScriptedAlchemy/tracedecay/commit/9c2b525ea6c965688095771eef2897a1717e672c))


### Performance Improvements

* **code-index:** hash exact attribution join lookups ([5fe6d0c](https://github.com/ScriptedAlchemy/tracedecay/commit/5fe6d0c641a47b8a841743e0722ae753f874d8c0))
* **code-index:** reuse resolved attribution identities ([c1d2d1a](https://github.com/ScriptedAlchemy/tracedecay/commit/c1d2d1a90d1ea80e1e1caf60ddcfc800edef83fa))
* **code-index:** share canonical attribution construction ([0e4c07e](https://github.com/ScriptedAlchemy/tracedecay/commit/0e4c07e7fd9ea817f018a41b1b4aca9ca19e2df1))
* **feedback:** batch affected-test retrieval by generation ([de6dd3a](https://github.com/ScriptedAlchemy/tracedecay/commit/de6dd3adee7d7834d804ba9632fefb6c891d2ce6))

## [1.0.0-beta.74](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.73...v1.0.0-beta.74) (2026-10-07)


### Bug Fixes

* **ci:** correct action version hints for dependency updates ([901e9c7](https://github.com/ScriptedAlchemy/tracedecay/commit/901e9c75d1af082310ca52ced0eaae7118ecab95))
* **daemon:** refuse unrecognized launchd activity states ([beac4af](https://github.com/ScriptedAlchemy/tracedecay/commit/beac4af0e0f404d2ef854393d755ea7d0e90bf48)), closes [#3162](https://github.com/ScriptedAlchemy/tracedecay/issues/3162)
* **daemon:** report launchd service state independently of sockets ([2099773](https://github.com/ScriptedAlchemy/tracedecay/commit/2099773b1523e9a203997355b83fc4f9c6450c9e))
* **daemon:** retire idle degraded project owners ([fd136d4](https://github.com/ScriptedAlchemy/tracedecay/commit/fd136d4d4407f60e89e4edda3dabb116c87a343f)), closes [#3157](https://github.com/ScriptedAlchemy/tracedecay/issues/3157)
* **git:** preserve terminal runtime publication refusals ([08544d2](https://github.com/ScriptedAlchemy/tracedecay/commit/08544d2b76c4af5ead0217f583855cb337db873f)), closes [#3159](https://github.com/ScriptedAlchemy/tracedecay/issues/3159)
* **hooks:** expose typed feedback cycle failure classes ([ddfda03](https://github.com/ScriptedAlchemy/tracedecay/commit/ddfda031a13516eccd9a41c3cf608fffc98f2f6a)), closes [#3168](https://github.com/ScriptedAlchemy/tracedecay/issues/3168)
* **index:** compress oversized graph records without data loss ([a768f3d](https://github.com/ScriptedAlchemy/tracedecay/commit/a768f3dddd2e70c9dfec835661eb310d9a918abf)), closes [#3167](https://github.com/ScriptedAlchemy/tracedecay/issues/3167)
* **index:** reap completed retiring owners before remount ([362e621](https://github.com/ScriptedAlchemy/tracedecay/commit/362e621816282acc246bfec9956451e9c5070135)), closes [#3166](https://github.com/ScriptedAlchemy/tracedecay/issues/3166)
* **memory:** honor native pages and retained mutex ownership ([4f1c6b2](https://github.com/ScriptedAlchemy/tracedecay/commit/4f1c6b29ece2036aa42b07f5cc40ce18563d4d0d))
* recover project availability and speed up feedback ([65827d8](https://github.com/ScriptedAlchemy/tracedecay/commit/65827d8544231e56348213ed2128d42a93962808))
* **search:** distinguish scanned files in grep summaries ([ca892db](https://github.com/ScriptedAlchemy/tracedecay/commit/ca892dbc40608b05172b97c83d256d91bee8b55f)), closes [#3158](https://github.com/ScriptedAlchemy/tracedecay/issues/3158)
* **search:** refuse dangling Git control links ([158e76b](https://github.com/ScriptedAlchemy/tracedecay/commit/158e76b74246fd5cad1305da06616a554819950f)), closes [#3163](https://github.com/ScriptedAlchemy/tracedecay/issues/3163)
* **search:** refuse non-git indexing without warming retries ([9a6ad6d](https://github.com/ScriptedAlchemy/tracedecay/commit/9a6ad6d90bfc8d71181a8f44e1f1b075246ae0c5))


### Performance Improvements

* **index:** index test attribution traversal and lookups ([95d88a4](https://github.com/ScriptedAlchemy/tracedecay/commit/95d88a41c63813b99840f93a710c2030c10ae9c7)), closes [#3169](https://github.com/ScriptedAlchemy/tracedecay/issues/3169)

## [1.0.0-beta.73](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.72...v1.0.0-beta.73) (2026-10-07)


### Bug Fixes

* Bazel test compatibility on macOS ([cbed880](https://github.com/ScriptedAlchemy/tracedecay/commit/cbed8800c1dd922ef81833912ebbd75de4e6e0e5))
* **bazel:** apply platform overrides after generic defaults ([b7d27ef](https://github.com/ScriptedAlchemy/tracedecay/commit/b7d27ef40b920e8166e631acd4e2ddc3655c1e81))
* **bazel:** bound Windows Rust dependency search paths ([7879be1](https://github.com/ScriptedAlchemy/tracedecay/commit/7879be1ced10b762fee3aa8c696ca234a3642def))
* **bazel:** build bundled SQLite with Cargo's LIBSQLITE3_FLAGS ([3f51fa9](https://github.com/ScriptedAlchemy/tracedecay/commit/3f51fa9ed24ebf568d9d463479660dd8ab6167fc))
* **bazel:** build serde_json and unit tests with Cargo's features ([14b8ffd](https://github.com/ScriptedAlchemy/tracedecay/commit/14b8ffd4576adaa7fd2722df124bc5799d6e6ec4))
* **bazel:** enable Windows links instead of copying runfiles ([686877e](https://github.com/ScriptedAlchemy/tracedecay/commit/686877e2a99987019b0e6f045ad21eede98e8553))
* **bazel:** give tests one resolution and the binaries Cargo would spawn ([a24afd2](https://github.com/ScriptedAlchemy/tracedecay/commit/a24afd228ab4d94c40a4f679b7be250682f784d0))
* **bazel:** keep Windows build-script headers under MAX_PATH ([558b65f](https://github.com/ScriptedAlchemy/tracedecay/commit/558b65f79aad48f33851c12a9d82475d462781d8))
* **bazel:** match per-crate opt-levels and stamp on Windows ([7114985](https://github.com/ScriptedAlchemy/tracedecay/commit/71149854ca9b4dd71bfe20a426e9daf15881f733))
* **bazel:** pass build scripts' C flags past rules_rust's CFLAGS ([1baabab](https://github.com/ScriptedAlchemy/tracedecay/commit/1baabab6a4e71fce1dd6f17c0566077dda92157d))
* **bazel:** preserve spaces in runfile paths ([76f42cd](https://github.com/ScriptedAlchemy/tracedecay/commit/76f42cd0d01ed6abb133358a5ee4564d9d395b75))
* **bazel:** preserve test runtime features and isolation ([68ff1ee](https://github.com/ScriptedAlchemy/tracedecay/commit/68ff1eeae9d763f25476f46d460f41f1073ba30f))
* **bazel:** resolve runfile targets from providers ([dc31b7e](https://github.com/ScriptedAlchemy/tracedecay/commit/dc31b7e14b23c0d5abac822c7ba60f726380ae4a))
* **bazel:** restore test execution and CI progress ([e22b850](https://github.com/ScriptedAlchemy/tracedecay/commit/e22b8506b7bdccdbad9eaff1f22efd94da51ad47))
* **bazel:** root runfiles_env paths at the workspace directory ([ae64f8d](https://github.com/ScriptedAlchemy/tracedecay/commit/ae64f8d966e18466ec7532b8b1d126714e4f05e0))
* **bazel:** run Rust tests with native rules and runfiles ([d4ee88f](https://github.com/ScriptedAlchemy/tracedecay/commit/d4ee88fb83a33a52406700c4b629154cefd6f23b))
* **bazel:** run tests from their crate and patch aws-lc's long include ([db0abfd](https://github.com/ScriptedAlchemy/tracedecay/commit/db0abfdb29dfd8bf9d96829a74cc14c102fc4755))
* **bazel:** run Windows genrules and stamping without bash lookups ([f46beb2](https://github.com/ScriptedAlchemy/tracedecay/commit/f46beb221da3de76da724fb7ae908158d6bf6eff))
* **bazel:** stage runtime resources for library tests ([debb3f4](https://github.com/ScriptedAlchemy/tracedecay/commit/debb3f47802cb1d963f3cfd0e12545b10d34c1b9))
* **ci:** avoid rebuilding Bazel tests twice ([0cf10f4](https://github.com/ScriptedAlchemy/tracedecay/commit/0cf10f4da2de718f138b22ac1b1dc78ae61b58de))
* **ci:** avoid rebuilding Bazel tests twice ([1be7037](https://github.com/ScriptedAlchemy/tracedecay/commit/1be703701403cccd311d4b9287dc2aa870b1601c))
* **ci:** avoid rebuilding Bazel tests twice ([#3123](https://github.com/ScriptedAlchemy/tracedecay/issues/3123)) ([0cf10f4](https://github.com/ScriptedAlchemy/tracedecay/commit/0cf10f4da2de718f138b22ac1b1dc78ae61b58de))
* **deps:** regenerate Playwright dependency locks ([5f63062](https://github.com/ScriptedAlchemy/tracedecay/commit/5f630624d1a8923ee3e3254de636538d4b20867f))
* **deps:** regenerate Zod embedded assets and Bazel lock ([0970990](https://github.com/ScriptedAlchemy/tracedecay/commit/09709900b11fc6b2e73f164d2d4077ee4140a020))
* **deps:** synchronize Bazel dependency lock ([7f997e2](https://github.com/ScriptedAlchemy/tracedecay/commit/7f997e2aa17b008f0e8f99ec363afe49a7fdc106))
* **deps:** synchronize Bazel dependency lock ([3785a64](https://github.com/ScriptedAlchemy/tracedecay/commit/3785a643939ef62214b95dc3fcfad31393a6471a))
* **deps:** synchronize Bazel dependency lock ([9b14dd3](https://github.com/ScriptedAlchemy/tracedecay/commit/9b14dd374b715bdacc7ba593368da754da393bcb))
* **deps:** synchronize Bazel dependency lock ([e6a47d7](https://github.com/ScriptedAlchemy/tracedecay/commit/e6a47d742d107c4c6fa9836f91634dcb0f3c6702))
* **deps:** synchronize Bazel dependency lock ([f4a95c6](https://github.com/ScriptedAlchemy/tracedecay/commit/f4a95c66d682e0e600534c4ec4a06a5e01d001e9))
* **deps:** synchronize pnpm and Bazel lockfiles ([8e68f60](https://github.com/ScriptedAlchemy/tracedecay/commit/8e68f6022554fdaa1a65003b5ba2661e1972bc80))
* **deps:** update dependency lucide-react to ^0.577.0 ([9da8b41](https://github.com/ScriptedAlchemy/tracedecay/commit/9da8b4167cd5eb1745d2feef837bb4bfbf7fb7ec))
* **deps:** update Lucide with synchronized dependency locks ([289ab1e](https://github.com/ScriptedAlchemy/tracedecay/commit/289ab1e04aed7580c9fb77c3cc227a746fc73a3b))
* **hooks:** honor explicit tracing in native capture callbacks ([498be91](https://github.com/ScriptedAlchemy/tracedecay/commit/498be9181c3bf09d13786eab77492e4ef4e0ce32))
* **hosts:** exclude Bazel convenience paths from registration ([fc80b39](https://github.com/ScriptedAlchemy/tracedecay/commit/fc80b397a5f0f000da33c33598e250e8d1289442))
* **hosts:** exclude Bazel convenience paths from registration ([8ea7d46](https://github.com/ScriptedAlchemy/tracedecay/commit/8ea7d466521833d04bd6c9f1a84e85c5ce3fe6cc))
* **hosts:** prefer installed executables over Bazel outputs ([6fa1005](https://github.com/ScriptedAlchemy/tracedecay/commit/6fa1005ddf5b89afcf65406e435f3bd51948a540))
* **index:** retain successors published during projection verification ([48a5694](https://github.com/ScriptedAlchemy/tracedecay/commit/48a5694819320e871acddc1e936f94cd85077cf2))
* **release:** refresh Cargo lock before frozen installation ([0eba95d](https://github.com/ScriptedAlchemy/tracedecay/commit/0eba95d402b1516f16394cd95c95845ed1f24029))
* **sessions:** publish an absent host record on its first sweep ([08994f4](https://github.com/ScriptedAlchemy/tracedecay/commit/08994f44fa9acf22b2ae47b7b248cf80a7e62bd4))
* **sessions:** retract stale inference before extending captures ([cae569c](https://github.com/ScriptedAlchemy/tracedecay/commit/cae569ccf491b1fb9d248ffca1845e97ccd5f66f))


### Performance Improvements

* **bazel:** resolve test features once for the whole workspace ([b39e82d](https://github.com/ScriptedAlchemy/tracedecay/commit/b39e82df2cea0493c027fbfb7221499e655552df))

## [1.0.0-beta.72](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.71...v1.0.0-beta.72) (2026-10-06)


### Bug Fixes

* **deps:** disable pnpm minimum release age ([4e94c24](https://github.com/ScriptedAlchemy/tracedecay/commit/4e94c2429b82404cf92e7af5d363d88d4f08c0cf))
* **deps:** disable pnpm minimum release age ([d5d9bfc](https://github.com/ScriptedAlchemy/tracedecay/commit/d5d9bfc4630209056b44eabb4b2739b871144e44))
* **deps:** disable pnpm minimum release age ([#3110](https://github.com/ScriptedAlchemy/tracedecay/issues/3110)) ([4e94c24](https://github.com/ScriptedAlchemy/tracedecay/commit/4e94c2429b82404cf92e7af5d363d88d4f08c0cf))
* **plugin:** refresh embedded ChatGPT bundle ([ac52861](https://github.com/ScriptedAlchemy/tracedecay/commit/ac52861653839b8be38394a59d2908dabc8fb601))
* **plugin:** refresh embedded ChatGPT bundle ([decfb39](https://github.com/ScriptedAlchemy/tracedecay/commit/decfb39dae82333b57117a124fdc02ce309ef3c6))
* **plugin:** refresh embedded ChatGPT bundle ([#3115](https://github.com/ScriptedAlchemy/tracedecay/issues/3115)) ([ac52861](https://github.com/ScriptedAlchemy/tracedecay/commit/ac52861653839b8be38394a59d2908dabc8fb601))
* **release:** regenerate Bazel metadata on version bumps ([2fe9865](https://github.com/ScriptedAlchemy/tracedecay/commit/2fe9865f05ddcde25a26fba768e33c3e23c8303e))
* **release:** regenerate Bazel metadata on version bumps ([00cd61b](https://github.com/ScriptedAlchemy/tracedecay/commit/00cd61bd746192cd482f428b947a2c2652462a27))
* **release:** regenerate Bazel metadata on version bumps ([#3112](https://github.com/ScriptedAlchemy/tracedecay/issues/3112)) ([2fe9865](https://github.com/ScriptedAlchemy/tracedecay/commit/2fe9865f05ddcde25a26fba768e33c3e23c8303e))
* **release:** regenerate versioned plugin bundle ([a705e5d](https://github.com/ScriptedAlchemy/tracedecay/commit/a705e5d226cbc706192ee13266fdd4be6fa42273))
* **release:** regenerate versioned plugin bundle ([d0e4685](https://github.com/ScriptedAlchemy/tracedecay/commit/d0e4685e7845ec100a1bb67485352532405fc514))
* **release:** regenerate versioned plugin bundle ([#3116](https://github.com/ScriptedAlchemy/tracedecay/issues/3116)) ([a705e5d](https://github.com/ScriptedAlchemy/tracedecay/commit/a705e5d226cbc706192ee13266fdd4be6fa42273))

## [1.0.0-beta.71](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.70...v1.0.0-beta.71) (2026-10-06)


### Bug Fixes

* **ci:** restore contracts and move Linux CI to Bazel ([6ba8a84](https://github.com/ScriptedAlchemy/tracedecay/commit/6ba8a84e3aff5c0a36cc1066a482e862a4d82ca3))
* **ci:** restore contracts and move Linux CI to Bazel ([#3106](https://github.com/ScriptedAlchemy/tracedecay/issues/3106)) ([6ba8a84](https://github.com/ScriptedAlchemy/tracedecay/commit/6ba8a84e3aff5c0a36cc1066a482e862a4d82ca3))
* **git:** complete missing co-change partner cutover ([62a4fc6](https://github.com/ScriptedAlchemy/tracedecay/commit/62a4fc6d0f414e7ffe65a24f20619302b779af3a))
* **windows:** cmd fixture stdin, refusal classification, and remaining path-spelling fixes ([6e188d8](https://github.com/ScriptedAlchemy/tracedecay/commit/6e188d8d6afd5a78bb254274d0ad459eb0523ea8))
* **windows:** preserve fixture stdin and path spelling ([#3034](https://github.com/ScriptedAlchemy/tracedecay/issues/3034)) ([6e188d8](https://github.com/ScriptedAlchemy/tracedecay/commit/6e188d8d6afd5a78bb254274d0ad459eb0523ea8))

## [1.0.0-beta.70](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.69...v1.0.0-beta.70) (2026-10-05)


### Features

* **search:** route name-shaped queries to the symbol lane ([0ed2023](https://github.com/ScriptedAlchemy/tracedecay/commit/0ed2023a2780163c9a98163177d97b30e057167d))


### Bug Fixes

* **ci:** repair release-shared checks and test drift ([a86ac80](https://github.com/ScriptedAlchemy/tracedecay/commit/a86ac80476a5698c52ee35cfcdc80c57f3de5e63))
* **ci:** repair release-shared checks and test drift ([#3095](https://github.com/ScriptedAlchemy/tracedecay/issues/3095)) ([a86ac80](https://github.com/ScriptedAlchemy/tracedecay/commit/a86ac80476a5698c52ee35cfcdc80c57f3de5e63))
* **code-index:** disclose ambiguous calls as caller gaps ([0bafb9b](https://github.com/ScriptedAlchemy/tracedecay/commit/0bafb9b0f63e053cf59c520f7feb2668fdfddd23))
* **code-index:** stop reading a held projection slot as work ([9c8bcfe](https://github.com/ScriptedAlchemy/tracedecay/commit/9c8bcfee369a9e5a0402f315efe5f4e8101b1ec7))
* **git:** attribute inferred branches to the captured span ([c601265](https://github.com/ScriptedAlchemy/tracedecay/commit/c6012655aa9c8c32add7a6e973c1d9c062d46652))
* **graph-db:** keep a serving code-shard head through the replay sweep ([51f9c77](https://github.com/ScriptedAlchemy/tracedecay/commit/51f9c772dc3206adb7c58fbd38e37f42b39e8619))
* **graph-db:** layer a linked worktree over its sibling's graph ([b0bd802](https://github.com/ScriptedAlchemy/tracedecay/commit/b0bd8029b574e9f9c6139f5d568c70730faa7a74))
* **index:** seal an edit's successor during text projection ([f5d3e83](https://github.com/ScriptedAlchemy/tracedecay/commit/f5d3e83f865985c0434c61be7d5553e405789acf))
* **lexical:** carry text artifact across added and removed files ([02d9804](https://github.com/ScriptedAlchemy/tracedecay/commit/02d9804f9ecb744cb81de53db8a2ed88fe881c6f))
* **plugin:** repair validation gates on master ([ef8f6e2](https://github.com/ScriptedAlchemy/tracedecay/commit/ef8f6e2ff4e6d2141f6bd2ce499ae6d5b6d2fa53))
* **plugin:** repair validation gates on master ([ef8f6e2](https://github.com/ScriptedAlchemy/tracedecay/commit/ef8f6e2ff4e6d2141f6bd2ce499ae6d5b6d2fa53))
* **private-fs:** admit a free lock after its admission deadline ([150e7db](https://github.com/ScriptedAlchemy/tracedecay/commit/150e7db3b6b8b24017a83f24dd2643ddb21300dc))
* **sessions:** fold the refresh begin into the first batch commit ([fe6b51a](https://github.com/ScriptedAlchemy/tracedecay/commit/fe6b51afdbb02aad7fa774ea3da1d832c2977445))
* **work:** seal cancellations that land before running ([6f5cd24](https://github.com/ScriptedAlchemy/tracedecay/commit/6f5cd24582a5ac5a7411cec978d41506a8cbd97d))


### Performance Improvements

* **sessions:** skip unchanged host bookkeeping writes on idle passes ([b9d82b3](https://github.com/ScriptedAlchemy/tracedecay/commit/b9d82b386a31349d1bb5ac23caca577959eeb83a))
* **work:** fold the Work graph journal once per read ([68d5b93](https://github.com/ScriptedAlchemy/tracedecay/commit/68d5b9377821db4661262a7847c85babbc02a99d))

## [1.0.0-beta.69](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.68...v1.0.0-beta.69) (2026-10-05)


### Features

* **context:** add checked edit impact and token budgets ([536047b](https://github.com/ScriptedAlchemy/tracedecay/commit/536047b3846ae54059aa06cd7f1069c49f5da899))
* **index:** report accurate generic ambiguity census ([f4b8918](https://github.com/ScriptedAlchemy/tracedecay/commit/f4b89185410c8a98f82a99360155079f426030e8))
* **retrieval:** disclose route, churn, misses, and co-change ([20175c2](https://github.com/ScriptedAlchemy/tracedecay/commit/20175c2e6dce4989fc7f8d7e767423e5b50aa11d))


### Bug Fixes

* **agent-hosts:** list routing-tracedecay in cursor plugin skills ([127ce18](https://github.com/ScriptedAlchemy/tracedecay/commit/127ce18e5550e0fc6268bba3cf7fc418262b0c1b))
* **agent-hosts:** simplify mutation outcome matches ([d1c83c3](https://github.com/ScriptedAlchemy/tracedecay/commit/d1c83c3898849a7a4f26a34228d016631ed83bd8))
* **bench:** wait for daemon-owned fixture readiness ([a439cab](https://github.com/ScriptedAlchemy/tracedecay/commit/a439cabecc7eef966d4c60c01a84a1e6ad16912c))
* **build:** isolate runtime benchmark fixture ([390cd90](https://github.com/ScriptedAlchemy/tracedecay/commit/390cd90a89a3d80f6366bda07afd26fa9edd4396))
* **chatgpt-extension:** refresh server for context tools ([80cf9a4](https://github.com/ScriptedAlchemy/tracedecay/commit/80cf9a479ea8930a002768987f5375f7025c4631))
* **ci:** refresh shared generated and lint authorities ([a230e8e](https://github.com/ScriptedAlchemy/tracedecay/commit/a230e8ed0badb9d3cdc2d48032693d84e732f372))
* **ci:** repair lanes broken by retrieval disclosure commit ([48e105a](https://github.com/ScriptedAlchemy/tracedecay/commit/48e105ad03b68e52ae286e9c2356ca8c3c0ec397))
* **ci:** restore plugin validation setup ([b87930a](https://github.com/ScriptedAlchemy/tracedecay/commit/b87930acf870c3da6c9878a0e5cbc2ae06a69dfe))
* **code-index:** seal ambiguity census as format revision 21 ([9e568b8](https://github.com/ScriptedAlchemy/tracedecay/commit/9e568b8b020c674f81dd7fd0b4f99c976de8d1c3))
* **git:** key file churn by project-relative path ([8a87f0b](https://github.com/ScriptedAlchemy/tracedecay/commit/8a87f0bc6280c54100b5ec09ec0508fc18f3bffa))
* **graph:** resolve full identities within indexed buckets ([929638e](https://github.com/ScriptedAlchemy/tracedecay/commit/929638e484e3882337f23eac9c00ad2106eae47c))
* **health:** steer agents to the weakest dimension ([59ce651](https://github.com/ScriptedAlchemy/tracedecay/commit/59ce651bad865e173de83f44be302c35d0d90b44))
* **health:** steer agents to the weakest dimension ([2b5f04e](https://github.com/ScriptedAlchemy/tracedecay/commit/2b5f04e737c1bc4a623b8ed832f598d41d769488)), closes [#3010](https://github.com/ScriptedAlchemy/tracedecay/issues/3010)
* **mcp:** use if/else for churn rank to satisfy match_bool ([46cafef](https://github.com/ScriptedAlchemy/tracedecay/commit/46cafef545569edc0541294105f02f99c9daa9fe))
* **mcp:** weight hotspots by file churn ([0baddcd](https://github.com/ScriptedAlchemy/tracedecay/commit/0baddcdd28543d98de0068fef84eebad3da5e26a))
* **mcp:** weight hotspots by file churn ([72daa4b](https://github.com/ScriptedAlchemy/tracedecay/commit/72daa4b7bae2a4c3a50696ea79b0bf4abf0f6ba6)), closes [#3011](https://github.com/ScriptedAlchemy/tracedecay/issues/3011)
* **memory:** distinguish restored graph lineage generations ([bb3eb73](https://github.com/ScriptedAlchemy/tracedecay/commit/bb3eb73decbf1d385da4c002663378822d20f6b8))
* **perf:** move small-fixture query group into large_repos bench ([3872584](https://github.com/ScriptedAlchemy/tracedecay/commit/38725843b088982e7639d9aabd06f76d32e12d6d))
* **sdk:** emit generated operations without trailing blank line ([31c7213](https://github.com/ScriptedAlchemy/tracedecay/commit/31c7213de19696c52f89e3d5aedbed944e370f08))


### Performance Improvements

* **work:** materialize only the current graph projection ([b378c39](https://github.com/ScriptedAlchemy/tracedecay/commit/b378c39dbe77872dc9c8b5c77de5416c4c395d73))
* **work:** reuse snapshot for duplicate topology evidence ([af5d1b7](https://github.com/ScriptedAlchemy/tracedecay/commit/af5d1b77f3b3bd02487fe9e078032c2a23b685b3))

## [1.0.0-beta.68](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.67...v1.0.0-beta.68) (2026-10-04)


### Bug Fixes

* **bench:** clear warnings without changing query coverage ([b0dc6b9](https://github.com/ScriptedAlchemy/tracedecay/commit/b0dc6b9bdbfa35550898c6083cbb7ce2ab61be85))
* **contracts:** carry freshness across served graph results ([92094ed](https://github.com/ScriptedAlchemy/tracedecay/commit/92094ed817029b8133bbcfd2880a6c730c9c32a4))
* **contracts:** type freshness on distribution reports ([c2f767d](https://github.com/ScriptedAlchemy/tracedecay/commit/c2f767da1105c42dd62cee6d12241189ba0a7977))
* **daemon:** await native graph without duplicate decoding ([612c0b3](https://github.com/ScriptedAlchemy/tracedecay/commit/612c0b3368bfe05a43de243e42d8c017f2dd80ea))
* **feedback:** admit test attribution on advisory demand ([108278b](https://github.com/ScriptedAlchemy/tracedecay/commit/108278be87f2073d4bb710276cf0811eb69e4a27))
* **git:** preserve history changes under session upserts ([e15a711](https://github.com/ScriptedAlchemy/tracedecay/commit/e15a7116d3cf3072bbfa046c35e21db115226122))
* **git:** track rewritten session history and replace inference ([505f1a1](https://github.com/ScriptedAlchemy/tracedecay/commit/505f1a1b9321d1a56d2a009aa9c6ef3eb29b7c4c))
* **hooks:** replay acknowledged delivery receipts durably ([51c1cb0](https://github.com/ScriptedAlchemy/tracedecay/commit/51c1cb07114b7c11e23aedabf3b3ff674005ef61))
* **index:** decline graph waits when activation is disabled ([c92586a](https://github.com/ScriptedAlchemy/tracedecay/commit/c92586a392e635ba24c496e5a7d5b3ff0e69c5a9))
* **observability:** retain production graph row counts ([b3f4d3c](https://github.com/ScriptedAlchemy/tracedecay/commit/b3f4d3cbc1aee7b8d13ea21d87e1279d06188674))
* recover stopped Claude graph, session, and worktree work ([8a66340](https://github.com/ScriptedAlchemy/tracedecay/commit/8a663405454b2ceb20ef3984863de12674c87cee))
* **retention:** recognize lexical initialization sidecars ([bdb3ad1](https://github.com/ScriptedAlchemy/tracedecay/commit/bdb3ad1ad13ab17dd4066e8d72f91e61382edb8e))
* **service:** isolate daemon tasks and launchd agents by profile ([e1494b2](https://github.com/ScriptedAlchemy/tracedecay/commit/e1494b2a83fbabee4eea64e3d3c321ba520739f0))
* **service:** remove obsolete runner profile arguments ([38de0fb](https://github.com/ScriptedAlchemy/tracedecay/commit/38de0fb435518b1bd4c1889707c48ae82aefe4f9))
* **tests:** isolate concurrent SDK journey builds ([ab3ab23](https://github.com/ScriptedAlchemy/tracedecay/commit/ab3ab233cd25c527ff82afe1bfd76d90d8bcfda0))
* **tests:** prevent retained-history cancellation lost wakeups ([27193b1](https://github.com/ScriptedAlchemy/tracedecay/commit/27193b1c95b2cc29b67fc04f466689e3d691a058))
* **windows:** drain the refused-connection test listener ([5b62c5e](https://github.com/ScriptedAlchemy/tracedecay/commit/5b62c5e91a9cccb2abda95d930bcc69f7eeddd15))
* **windows:** preserve checkout bytes and resolve executable shims ([ae1504c](https://github.com/ScriptedAlchemy/tracedecay/commit/ae1504c61769e12f78d85e52638231b8dabc4f55))
* **windows:** prove cache currency with closed-handle NTFS USNs ([ec66c8e](https://github.com/ScriptedAlchemy/tracedecay/commit/ec66c8e806427b8996f6bdc432c3ea36b1b68e6f))
* **windows:** provider fixture stdin and refusal classification ([cb85253](https://github.com/ScriptedAlchemy/tracedecay/commit/cb85253d92f8bbac88a42c71a7455b27a7734c18))
* **windows:** remove needless project-root borrow ([44a31a6](https://github.com/ScriptedAlchemy/tracedecay/commit/44a31a6718b2186de42442cea362ef3f9ec17b97))
* **worktrees:** separate inspection tag from Git operation ([03b3c6e](https://github.com/ScriptedAlchemy/tracedecay/commit/03b3c6ecf7f419dcafc5749ab24336ec793c10a7))

## [1.0.0-beta.67](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.66...v1.0.0-beta.67) (2026-10-04)


### ⚠ BREAKING CHANGES

* **sessions:** session stores at LCM schema 14 (written by v1.0.0-beta.66) are refused with the typed reset and are recreated empty by `tracedecay wipe --stale --yes`; the message projector version moves to claude-session-message-v7.
* **query:** lexical artifact revision 30 is refused as incompatible and rebuilt from the sealed generation; staging files at revision 30 are discarded.
* **sessions:** session-temporal schema 8 adds session_temporal_resets, and the observation-projection schema adds observation_source_presence and observation_source_rewrites. Existing stores of either older shape are refused as stale; clear them with the typed scoped reset `tracedecay wipe --stale --yes`.
* **code-index:** the sealed code-generation format revision moves from 19 to 20; a revision-19 store takes the typed SupersededSealedGenerationRevision refusal and rebuilds from source.

### Features

* **hosts:** stage ChatGPT bundles and add the Codex explorer ([#2916](https://github.com/ScriptedAlchemy/tracedecay/issues/2916)) ([af1e328](https://github.com/ScriptedAlchemy/tracedecay/commit/af1e328e708dd9ab4ec80da42ee7e9968427aae3))
* **logging:** log span close timings under TRACEDECAY_SPAN_TIMINGS=1 ([59c15f4](https://github.com/ScriptedAlchemy/tracedecay/commit/59c15f499a6fc22923b665327bf581e4b5db9ed2))


### Bug Fixes

* **agent-hosts:** drop deleted profiling skill from cursor list ([d9ec5e5](https://github.com/ScriptedAlchemy/tracedecay/commit/d9ec5e5b8b415fa95f8bf34738101fcbcbfaa9d7))
* answer refusals as typed problems on cli, mcp and memory ([5be0c2a](https://github.com/ScriptedAlchemy/tracedecay/commit/5be0c2a7e25942f29bdd2526a65a783f83343368))
* **application:** refuse file reads of unpublished paths ([48a8595](https://github.com/ScriptedAlchemy/tracedecay/commit/48a8595bfc6ff81459d966a6ecb21be770462afc))
* **bench:** carry context file listing into seed_all (no refetch) ([d0707be](https://github.com/ScriptedAlchemy/tracedecay/commit/d0707befe834d19c4c3de73e722babb308803d65))
* **bench:** carry scout work identity inside delivery claim ([5b57ee7](https://github.com/ScriptedAlchemy/tracedecay/commit/5b57ee76e02a96f3755124989f31494a58f399c9))
* **bench:** inline affected-test path extractor (closure lifetime) ([48a50c3](https://github.com/ScriptedAlchemy/tracedecay/commit/48a50c3deb9be549befb6b36d02cbd370f7d9376))
* **bench:** isolate work chains and mint actor-owned scope sets ([e265602](https://github.com/ScriptedAlchemy/tracedecay/commit/e265602642a28d60dd3a817bef1e863e74399565))
* **bench:** keep queries.rs coverage-free for its standalone bench root ([cb666fd](https://github.com/ScriptedAlchemy/tracedecay/commit/cb666fdaaf8785ce9ef3df65a876aab60d88d85b))
* **bench:** parse pin-mismatch digest hints, capture live wf revision ([282db6c](https://github.com/ScriptedAlchemy/tracedecay/commit/282db6c8b7d2c1e06ba63f0efd79a230c1a7a3f1))
* **bench:** unblock verified reads and chain coverage in large_repos ([c17e0d8](https://github.com/ScriptedAlchemy/tracedecay/commit/c17e0d81fdbff09317b3d4e5c96f4188e7db5f19))
* **capture:** record Claude gitBranch as Git branch evidence ([67e5948](https://github.com/ScriptedAlchemy/tracedecay/commit/67e594881d175789b855be8c3ddc92e5cc61b620))
* **chatgpt-extension:** serve through symlinks, drain stderr, surface errors ([c103d0e](https://github.com/ScriptedAlchemy/tracedecay/commit/c103d0e8412ff7147220ca2813d5002313f603d5))
* **chatgpt-extension:** serve through symlinks, surface tool errors ([e20070d](https://github.com/ScriptedAlchemy/tracedecay/commit/e20070debbf5cf3fd56cc7916ce301125cdc20e3))
* **cli:** add --json to query commands and route branch list to stdout ([1383d8a](https://github.com/ScriptedAlchemy/tracedecay/commit/1383d8abdc1be7019c72dadcdb7a9fc579d48d8b))
* **cli:** connect selected retained effects to the target project ([1a912e5](https://github.com/ScriptedAlchemy/tracedecay/commit/1a912e5d72164209ad748a744e912539cc2a9a3e))
* **cli:** derive session sync retryability from termination ([ae23872](https://github.com/ScriptedAlchemy/tracedecay/commit/ae23872a5ff8243f6dab9da739c0015cd3820fef))
* **cli:** honour --json and stdout routing for [#2890](https://github.com/ScriptedAlchemy/tracedecay/issues/2890) rows ([cd16bf2](https://github.com/ScriptedAlchemy/tracedecay/commit/cd16bf2293c3abfb3a32d08c3c056eb9b9089d7e))
* **cli:** let sync-status report deferred import catch-up ([24ff382](https://github.com/ScriptedAlchemy/tracedecay/commit/24ff3829a99be8bcf73b398d01e65908a0532908))
* **cli:** list only projects this profile holds a store for ([357195e](https://github.com/ScriptedAlchemy/tracedecay/commit/357195e98d31810f7759781429076876bdc274bc))
* **cli:** mark printed remote refusals as already rendered ([f77d97b](https://github.com/ScriptedAlchemy/tracedecay/commit/f77d97bac86be8dc9d26db81b038360826e960fe))
* **cli:** name the session sync source so status rejects git gaps ([52b8873](https://github.com/ScriptedAlchemy/tracedecay/commit/52b8873f8e67e88ceb2047316cc966a456de84ce))
* **cli:** type session sync admission refusals by kind ([0446ce5](https://github.com/ScriptedAlchemy/tracedecay/commit/0446ce5bb7c866442048d27a2841206952b53c42))
* **code-extraction:** treat shadowed receiver params as generic ([7c0469d](https://github.com/ScriptedAlchemy/tracedecay/commit/7c0469d2359b47d309e1d49f6fa97aa5ebbc7604))
* **code-index-runtime:** serve the outgoing graph until successor warms ([9876444](https://github.com/ScriptedAlchemy/tracedecay/commit/98764443f166c97a5267187a4daf00c1877ab172))
* **code-index-runtime:** serve the outgoing graph until successor warms ([211f71c](https://github.com/ScriptedAlchemy/tracedecay/commit/211f71c2ff0d26f785b3a9e2661ebc1adb3338ed))
* **code-index:** box the carried symbol row to satisfy clippy ([c1ca558](https://github.com/ScriptedAlchemy/tracedecay/commit/c1ca55875db11824299b25c76a9eb9b96c7718b5))
* **code-index:** claim a wake's permit with its stamp ([d7caf3a](https://github.com/ScriptedAlchemy/tracedecay/commit/d7caf3aaac2ae4dd7b13b30874e53517b5d5e77f))
* **code-index:** close Go satisfaction review gaps ([cbd1629](https://github.com/ScriptedAlchemy/tracedecay/commit/cbd162924e8947b8b87538d84999ed714c37cb4d))
* **code-index:** find Go interface implementors across files ([ce66a0e](https://github.com/ScriptedAlchemy/tracedecay/commit/ce66a0e7011e695dc37c3f4173b6ca21d97777d9))
* **code-index:** index TS namespaces, gap computed receivers ([#2965](https://github.com/ScriptedAlchemy/tracedecay/issues/2965)) ([6372128](https://github.com/ScriptedAlchemy/tracedecay/commit/63721281671eea6a086849eceaf91c002d922e92))
* **code-index:** inventory the outgoing graph a refresh waits on ([8d4e66f](https://github.com/ScriptedAlchemy/tracedecay/commit/8d4e66f1ff1fe7821d6dc2c047bd46f90a30b6d9))
* **code-index:** inventory the outgoing graph a refresh waits on ([156914c](https://github.com/ScriptedAlchemy/tracedecay/commit/156914c9c6f6aa972345a9020955806c613525ac))
* **code-index:** loosen only Go methods naming receiver type params ([b4ccb67](https://github.com/ScriptedAlchemy/tracedecay/commit/b4ccb67aea082efd4967a6bf7d26277569aaf72f))
* **code-index:** mark every identifier exact read partial ([b3b4f75](https://github.com/ScriptedAlchemy/tracedecay/commit/b3b4f75a12cf499fab5a150e0a1715db997e4cfa))
* **code-index:** mark runtime Go implementations partial if undecided ([bb64284](https://github.com/ScriptedAlchemy/tracedecay/commit/bb64284f61f6f7d2b6a7a148822273cae55a3f71))
* **code-index:** promote Go methods from embedded fields and aliases ([c89b239](https://github.com/ScriptedAlchemy/tracedecay/commit/c89b239400533da0da0d488ce671e30cf58f5925))
* **code-index:** re-point referencing files with no movable picks ([e6b7c28](https://github.com/ScriptedAlchemy/tracedecay/commit/e6b7c2858b8192485fc8b251ec4643a412db0d4d))
* **code-index:** re-resolve referencing files with no movable picks ([56965c1](https://github.com/ScriptedAlchemy/tracedecay/commit/56965c16b819715291f90ec9da7b8491534bb068))
* **code-index:** release the held graph on refusal and serve it first ([b82cfb1](https://github.com/ScriptedAlchemy/tracedecay/commit/b82cfb134b835613d2ca88719086d2a72e28f94f))
* **code-index:** report a decode failure over the error it caused ([123e256](https://github.com/ScriptedAlchemy/tracedecay/commit/123e256ce65e50a32e256d25df7702f0a0175015))
* **code-index:** report undecided Go implementors as partial ([8a0424a](https://github.com/ScriptedAlchemy/tracedecay/commit/8a0424a50628f2a3ee70d6ae8fc18163b90c886e))
* **code-index:** resolve Go promotion by selector depth ([d207ed8](https://github.com/ScriptedAlchemy/tracedecay/commit/d207ed8eb2fc6cafaa8784b0e68d48df21d6b0d3))
* **code-index:** scan when a catalog carry finds itself corrupt ([6bfde87](https://github.com/ScriptedAlchemy/tracedecay/commit/6bfde87e02007d28ccf550f83c172d75bf0d16c3))
* **code-index:** seal Go method-set edits cold ([95b8c18](https://github.com/ScriptedAlchemy/tracedecay/commit/95b8c18a772ed06f0e29afda1f31d05a37cde0fe))
* **code-index:** serve a complete seat that lands after the read misses ([65d6f7f](https://github.com/ScriptedAlchemy/tracedecay/commit/65d6f7f880b5955a07e0239238192190737a789f))
* **code-index:** serve a complete seat that lands after the read misses ([c1253b6](https://github.com/ScriptedAlchemy/tracedecay/commit/c1253b6ac27efd0b9d5f7cd67993331e85292579))
* **code-index:** truthful exact occurrence coverage ([221b411](https://github.com/ScriptedAlchemy/tracedecay/commit/221b41155fdcea47991bce1a2121c8ec295009e7)), closes [#2884](https://github.com/ScriptedAlchemy/tracedecay/issues/2884)
* **contracts:** declare freshness on node and impact results ([d49b863](https://github.com/ScriptedAlchemy/tracedecay/commit/d49b863a6dce333165a5115a072574b9d98830fb))
* **contracts:** declare freshness on node and impact results ([7788840](https://github.com/ScriptedAlchemy/tracedecay/commit/7788840659f5096fa8c3bb4d43e2bf915325727f))
* **daemon-service:** drop retired commit-index from census and grants ([845b6f1](https://github.com/ScriptedAlchemy/tracedecay/commit/845b6f1b112c6c6b3b9462b49e43fa293027b20c))
* **daemon-service:** remove dangling metrics calls and empty guards ([e8ef679](https://github.com/ScriptedAlchemy/tracedecay/commit/e8ef67975dcd5eab415222be32c295d673f195b0))
* **daemon:** remove four load races in lib tests ([#2986](https://github.com/ScriptedAlchemy/tracedecay/issues/2986)) ([b0c4067](https://github.com/ScriptedAlchemy/tracedecay/commit/b0c406757a9a3cd01c1e0a7ed1e6033d165c098c))
* **daemon:** shut down composition server after aborted index wait ([f54dabd](https://github.com/ScriptedAlchemy/tracedecay/commit/f54dabddafe18b4625597eb5510092b3bb4435fc))
* **doctor:** keep the human report off stderr under --json ([5ae68bd](https://github.com/ScriptedAlchemy/tracedecay/commit/5ae68bd8b9bbcff77267c237c80707d89242b87e))
* **doctor:** name drifted host components; detect CLI hosts ([#3002](https://github.com/ScriptedAlchemy/tracedecay/issues/3002)) ([d3a0371](https://github.com/ScriptedAlchemy/tracedecay/commit/d3a037138c93972d5b71cb6c84b8f8ca9aca02ba)), closes [#2982](https://github.com/ScriptedAlchemy/tracedecay/issues/2982)
* **doctor:** report a verifying code index as stale like status ([a9b9dd7](https://github.com/ScriptedAlchemy/tracedecay/commit/a9b9dd75ee5feab667203bc4d56da0ad494ef27b))
* **git-correlation:** drop legacy failure receipts at migration ([b116d76](https://github.com/ScriptedAlchemy/tracedecay/commit/b116d76b825c6731b5951389afe215607718172b))
* **git:** decode index records stored before commit removal ([23380b4](https://github.com/ScriptedAlchemy/tracedecay/commit/23380b475d6603a0617763728e52f219c0a8f1fd))
* **global-db:** keep session schema bumps off global.db ([#2992](https://github.com/ScriptedAlchemy/tracedecay/issues/2992)) ([2b41229](https://github.com/ScriptedAlchemy/tracedecay/commit/2b4122900e4f95148e231511d30e2f9d4848171c)), closes [#2979](https://github.com/ScriptedAlchemy/tracedecay/issues/2979)
* **graph-db:** check each streamed target is intact ([9dea972](https://github.com/ScriptedAlchemy/tracedecay/commit/9dea9725b657c949ab4b4ac1f5cb6ff7cbb175f5))
* **graph-db:** hold visited targets until the read proves intact ([421b8cc](https://github.com/ScriptedAlchemy/tracedecay/commit/421b8cc9c02eedd97ddb55d9fc0ecbd7a12655f1))
* **graph-db:** verify sealed pages after every base read ([f522e37](https://github.com/ScriptedAlchemy/tracedecay/commit/f522e37bb2cbc6c00edd12e8f4a2406eb2a1d3ef))
* **graph-db:** verify sealed pages after every base read ([3d840ca](https://github.com/ScriptedAlchemy/tracedecay/commit/3d840ca2cd398a9a437aa85760c5722a789d92e9))
* **graph:** truthful coverage and freshness on graph reads ([69b73bf](https://github.com/ScriptedAlchemy/tracedecay/commit/69b73bfcb7b2e049bcf4710538e406d04e18eed6))
* **host-admission:** root Git evidence drains without provenance ([a15717d](https://github.com/ScriptedAlchemy/tracedecay/commit/a15717dce4c0541002932882ccb2cb227c515a75))
* **kimi:** never pool the kimi web plugin install connection ([fc9ec83](https://github.com/ScriptedAlchemy/tracedecay/commit/fc9ec838f5a1fc150f2debed4a621fd9ae389845))
* **maintenance:** drop leftover gauge guards and identity fns ([cb43365](https://github.com/ScriptedAlchemy/tracedecay/commit/cb43365de2f99ec63ce8e74c1ea2f7cb92ba1f27))
* **mcp:** carry the worktree verdict on array and truncated JSON ([18e4849](https://github.com/ScriptedAlchemy/tracedecay/commit/18e4849b9eda659fa06dd9cc836ecb6bd76689ce))
* **mcp:** keep the owner problem record on refusal errors ([184e321](https://github.com/ScriptedAlchemy/tracedecay/commit/184e321fb581fe151f481f28370eb442c3476f43))
* **mcp:** open every graph read with the worktree verdict ([8c55a23](https://github.com/ScriptedAlchemy/tracedecay/commit/8c55a238cc72b3a82071f1ef40ed8430d474d6eb))
* **mcp:** render an owner denial record as a denial ([572b93d](https://github.com/ScriptedAlchemy/tracedecay/commit/572b93d1eed662a88ed6ac8d915d66e8132993ea))
* **mcp:** render route refusals in the caller's requested format ([654992b](https://github.com/ScriptedAlchemy/tracedecay/commit/654992bc6ef090057865c13339d3ef9d43cab59d))
* **mcp:** report unknown impact seeds and print callers cursor once ([030abef](https://github.com/ScriptedAlchemy/tracedecay/commit/030abef4b7049f6cb1bb84490113775016ea4c68))
* **mcp:** report unknown impact seeds and print the callers cursor once ([2452d0d](https://github.com/ScriptedAlchemy/tracedecay/commit/2452d0d73682c1e10403220b33ddbdd1efb4cd65))
* **mcp:** route selected fact writes to the target project ([#2892](https://github.com/ScriptedAlchemy/tracedecay/issues/2892)) ([5502a81](https://github.com/ScriptedAlchemy/tracedecay/commit/5502a81a9272e34ea3f176d73fe869fc1a41fc8c))
* **mcp:** satisfy clippy for refusal format threading ([633aca7](https://github.com/ScriptedAlchemy/tracedecay/commit/633aca7acd475b803ed2d1e6c5f066a0fece12b8))
* **memory:** document unknown-id refusals; reword foreign write refusal ([f013bc1](https://github.com/ScriptedAlchemy/tracedecay/commit/f013bc19634c26c721b886950e6e464b53ba35c1))
* **memory:** drop unreachable not_found fact results ([982b8f5](https://github.com/ScriptedAlchemy/tracedecay/commit/982b8f55431613d9928db4672fc118af82ccc5d7))
* **memory:** write selected-project facts and refuse unknown fact ids ([2a3eea5](https://github.com/ScriptedAlchemy/tracedecay/commit/2a3eea513982cb169ad032c7a9f22a933bc21e41))
* **observability:** keep spans off awaits and metrics infallible ([2da56c1](https://github.com/ScriptedAlchemy/tracedecay/commit/2da56c192d2f5b0e64e853480eb505dc0e663348))
* **projection:** keep a Claude session's cwd for history evidence ([5f76c94](https://github.com/ScriptedAlchemy/tracedecay/commit/5f76c94fa60ea6caa23648e6b701dd562d800ef9))
* **query:** answer each exact occurrence from its innermost row ([95be51f](https://github.com/ScriptedAlchemy/tracedecay/commit/95be51f8170a61100fb3ef6d96e3cee84e1f4e82))
* **query:** answer each exact occurrence from its owning chunk ([3ff6f89](https://github.com/ScriptedAlchemy/tracedecay/commit/3ff6f89cb7a66abf2c785118b15ae4ede3f2e3e0))
* **query:** answer each exact occurrence from its owning chunk ([7526075](https://github.com/ScriptedAlchemy/tracedecay/commit/752607521743ad0ac59fe0640618e210b75de484))
* **query:** drop partial carry copies on interruption ([88b54fb](https://github.com/ScriptedAlchemy/tracedecay/commit/88b54fb4832f8324e7c3f593b9fbf5f91230196a))
* **query:** match exact evidence against parsed request literals ([b80903e](https://github.com/ScriptedAlchemy/tracedecay/commit/b80903e60571341f0a42a92bb37514e6266d526f))
* **query:** match exact evidence against parsed request literals ([782ce1b](https://github.com/ScriptedAlchemy/tracedecay/commit/782ce1b421bef3599a90b238684eb584af18f5b9))
* **query:** match typed exact literals by their parsed bytes ([fd4a469](https://github.com/ScriptedAlchemy/tracedecay/commit/fd4a4691518a84533bb7444cd89e4953d757e19c))
* **query:** pair the exact matched literal with its filtered kind ([76a2066](https://github.com/ScriptedAlchemy/tracedecay/commit/76a2066d933476c3a83767d98ce4f7c3317455af))
* **query:** parse typed exact literals; scope lexical before the cap ([de1f35c](https://github.com/ScriptedAlchemy/tracedecay/commit/de1f35c4d2efcb448632bc0cca664e42b557ac4d))
* **query:** port the lexical catchup bench to sealed publication ([c35dd4d](https://github.com/ScriptedAlchemy/tracedecay/commit/c35dd4dc4b51386605b5b94baa9d30ca8af86f86))
* **query:** port the lexical catchup bench to sealed publication ([976f023](https://github.com/ScriptedAlchemy/tracedecay/commit/976f0232c6a3cafdb5dd152b51e15d543b6cf50c))
* **query:** scope exact matches before the candidate cap ([9580702](https://github.com/ScriptedAlchemy/tracedecay/commit/9580702132b6cef7d0224d86a4191394655e2585))
* **query:** scope lexical matches before the candidate cap ([d992411](https://github.com/ScriptedAlchemy/tracedecay/commit/d992411d5bcaa985ef54f604c711538009a5e626))
* root-cause two master flakes (spool drain wake, invisible wake permit) ([18a5f94](https://github.com/ScriptedAlchemy/tracedecay/commit/18a5f94bf15e604c44ba4cd3d38dacfdd7deeb53))
* **session-memory:** refuse remove and supersede of unknown fact ids ([0772dfc](https://github.com/ScriptedAlchemy/tracedecay/commit/0772dfc4a96ba8de2990249281a2ee52f9091e76))
* **session-runtime:** count Git evidence commits in the commit budget ([f94eacf](https://github.com/ScriptedAlchemy/tracedecay/commit/f94eacf71f3238632a189e0cd914a0c12584a9b5))
* **session-runtime:** count Git evidence commits in the commit budget ([919f788](https://github.com/ScriptedAlchemy/tracedecay/commit/919f788a57cff66aa61c998f50baecc6a01a76e1))
* **session-runtime:** restore retry-class observations in refresh worker ([f492f1f](https://github.com/ScriptedAlchemy/tracedecay/commit/f492f1ff763aea9bd7415e064eb05c7108b95134))
* **sessions:** attribute linked-worktree sessions to their worktree ([48bec17](https://github.com/ScriptedAlchemy/tracedecay/commit/48bec17acbba6888536e6e05fbe343461d919534))
* **sessions:** attribute linked-worktree sessions to their worktree ([0dc3d03](https://github.com/ScriptedAlchemy/tracedecay/commit/0dc3d0334124f53853f0667f6953f5ff451b66b1))
* **sessions:** index session history from the retained session cwd ([250d0fd](https://github.com/ScriptedAlchemy/tracedecay/commit/250d0fdf289a39cc245a927e7a6b2aeba10e20be))
* **sessions:** keep each scope's settled proof of a replaced transcript ([1889048](https://github.com/ScriptedAlchemy/tracedecay/commit/18890486e93ab7766fd3b45082b319359a31ba32))
* **sessions:** locate each Codex record at its turn_context cwd ([0f90c60](https://github.com/ScriptedAlchemy/tracedecay/commit/0f90c6018fef4b4ad79d8f6e6dab7d04663a241f))
* **sessions:** order git catch-up by change sequence ([8b57ca0](https://github.com/ScriptedAlchemy/tracedecay/commit/8b57ca02d3f9f9534f479ce30d2853e272ef1913))
* **sessions:** order git catch-up by change sequence ([776dbc8](https://github.com/ScriptedAlchemy/tracedecay/commit/776dbc82c92e158c3d9d9aa264bc220bb28400fc))
* **sessions:** page git scope identity reads under the row cap ([e530e26](https://github.com/ScriptedAlchemy/tracedecay/commit/e530e263e7dfdf16660ac52292a5c2609e638376))
* **sessions:** page git scope identity reads under the row cap ([0d3e2f4](https://github.com/ScriptedAlchemy/tracedecay/commit/0d3e2f413ea03fc88ba50bfcdd7481c1445b9708))
* **sessions:** pass admitted project root to git convergence ([1658a5d](https://github.com/ScriptedAlchemy/tracedecay/commit/1658a5da6884c040a5d9ea44280a87e0cd85004a))
* **sessions:** render block content and carry Claude git branch ([8b8151d](https://github.com/ScriptedAlchemy/tracedecay/commit/8b8151d720d916f20ce6aa2c3e8e36d042c4179d))
* **sessions:** reset shipped v6 message stores through LCM schema 15 ([52954a8](https://github.com/ScriptedAlchemy/tracedecay/commit/52954a83a310941e6aa6f153f6ee13ec31e93e26))
* **sessions:** resolve a removed cwd through its surviving worktree ([9684a89](https://github.com/ScriptedAlchemy/tracedecay/commit/9684a8946b31443cab488f24445eeada9c982edc))
* **sessions:** retire only the advancing cursor's own resume proof ([97493d5](https://github.com/ScriptedAlchemy/tracedecay/commit/97493d5bf15f118927734a5ff22e4f5a67de955a))
* **sessions:** retire records a rewritten transcript drops ([#2975](https://github.com/ScriptedAlchemy/tracedecay/issues/2975)) ([770d178](https://github.com/ScriptedAlchemy/tracedecay/commit/770d1783ce86b82e7c24ebb2c700090716330dbe)), closes [#2947](https://github.com/ScriptedAlchemy/tracedecay/issues/2947)
* **sessions:** stop re-reading a replaced transcript on every idle poll ([1ab43d4](https://github.com/ScriptedAlchemy/tracedecay/commit/1ab43d4aaada8be500c9f5a69bded517acb60d9b))
* **storage:** count a repo marker only with this profile's shard ([cba0c1f](https://github.com/ScriptedAlchemy/tracedecay/commit/cba0c1f08a7fc1c0f38e9653f736f4fcea59d1ed))
* **tests:** pass project root to git evidence convergence ([413755b](https://github.com/ScriptedAlchemy/tracedecay/commit/413755b1f699477f7ca7d1ca744ed0b4000dedc3))
* **tests:** pass project root to git evidence convergence ([97ff175](https://github.com/ScriptedAlchemy/tracedecay/commit/97ff175f7131a314f08e61d850c8d57941a7f90e))
* **tests:** seed daemon stores only between daemon processes ([bbedd75](https://github.com/ScriptedAlchemy/tracedecay/commit/bbedd756979f990be63bd3c41170d66cb1b7ca14))
* **tests:** seed daemon stores only between daemon processes ([a588739](https://github.com/ScriptedAlchemy/tracedecay/commit/a5887395aef3c6a07372992174ad05890dc09e0f))
* tidy leftovers from the hotpath removal ([1f0672f](https://github.com/ScriptedAlchemy/tracedecay/commit/1f0672f4c922e1244d7a98f6dd717ababd3ab480))
* verify carried text parents and build cold on carry failure ([10a8ba0](https://github.com/ScriptedAlchemy/tracedecay/commit/10a8ba06ffe805287e4c9835bc1757955650cdba))
* verify carried text parents and build cold on carry failure ([101bdbe](https://github.com/ScriptedAlchemy/tracedecay/commit/101bdbe5b986b311f01e9e69fdce6241507c2250))
* **windows:** close path-spelling, DACL, and witness gaps ([#2966](https://github.com/ScriptedAlchemy/tracedecay/issues/2966)) ([96907cf](https://github.com/ScriptedAlchemy/tracedecay/commit/96907cf4a4f6b706355b5ca0bfcf6f849ad3010f))


### Performance Improvements

* **code-extraction:** static metric names, skip unless tracing ([fa9fee0](https://github.com/ScriptedAlchemy/tracedecay/commit/fa9fee0e6bbc1161c3807f9e021ad3f9d0309ca1))
* **code-index:** carry the warm catalog across a one-file edit ([e320217](https://github.com/ScriptedAlchemy/tracedecay/commit/e32021743d8b49ceec1c40ee3049236da3418b9c))
* **code-index:** check the file set before decoding parent evidence ([804be0a](https://github.com/ScriptedAlchemy/tracedecay/commit/804be0ab4873464309f33dfb4e5d69749f4f52d6))
* **code-index:** seal one-file edits over the sealed parent ([#2985](https://github.com/ScriptedAlchemy/tracedecay/issues/2985)) ([88e5b13](https://github.com/ScriptedAlchemy/tracedecay/commit/88e5b13ef98b38f09ef5e6ad8ae8b5e350107235))
* **code-index:** skip metric atomics and walks unless tracing ([03f6ca9](https://github.com/ScriptedAlchemy/tracedecay/commit/03f6ca914f68f4c52d8c2fccee838c6ee9fadc02))
* **code-index:** WIP carry the warm catalog across a one-file edit ([622cc5a](https://github.com/ScriptedAlchemy/tracedecay/commit/622cc5ab75c1e13d962407ad8506efd8f53b068a))
* **db:** batch the diagnostics probe and span identity reads ([#2963](https://github.com/ScriptedAlchemy/tracedecay/issues/2963)) ([fa09211](https://github.com/ScriptedAlchemy/tracedecay/commit/fa092114ea080cee0fa76295edd0a2ea22dc38f9))
* dedupe lexical field scans, group opencode page probes, share SSE source poll, batch payload upserts ([dbffb47](https://github.com/ScriptedAlchemy/tracedecay/commit/dbffb477b3e1456fb5e9273ebe97ab5f52506e26))
* **graph-db:** gate grafeo census and corpus walks on tracing ([8de823d](https://github.com/ScriptedAlchemy/tracedecay/commit/8de823d22330e207aaacfd5a4ef74f19bfe951f3))
* **graph-db:** serve the sealed generation in place ([#2993](https://github.com/ScriptedAlchemy/tracedecay/issues/2993)) ([f4c46f1](https://github.com/ScriptedAlchemy/tracedecay/commit/f4c46f1d05111c78482abf7750ce369ffae9f691))
* **hooks:** gate spool gauges and lease atomics on tracing ([65af763](https://github.com/ScriptedAlchemy/tracedecay/commit/65af76340fdc74365b8fc8539a7b4800174312ba))
* **mcp:** compute bounded tool label only when traced ([97fa81a](https://github.com/ScriptedAlchemy/tracedecay/commit/97fa81a465df60a74549f7f6590cb4c920fbf916))
* **query:** carry the parent text artifact across an edit ([#3004](https://github.com/ScriptedAlchemy/tracedecay/issues/3004)) ([1386c99](https://github.com/ScriptedAlchemy/tracedecay/commit/1386c996286f1ccb290b0a5b8071b047ec9ea80c))
* **query:** gate sampled timing and fullscan reads on tracing ([01bf9ac](https://github.com/ScriptedAlchemy/tracedecay/commit/01bf9aced4759b6869918073db4c17a1b1ff826d))
* **query:** skip artifact batch metric walks unless tracing ([db5d1f1](https://github.com/ScriptedAlchemy/tracedecay/commit/db5d1f1b3417f926264238fb60ce8f760b31ad72))
* **sessions:** settle the relation receipt in the activation commit ([d09d4d5](https://github.com/ScriptedAlchemy/tracedecay/commit/d09d4d50749f5f2b5053f3e7a3c5723e752f7ba4))
* **sessions:** settle the relation receipt in the activation commit ([9e85939](https://github.com/ScriptedAlchemy/tracedecay/commit/9e859398c59d137559ca466f282f53244fed715c))

## [1.0.0-beta.66](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.65...v1.0.0-beta.66) (2026-10-02)


### ⚠ BREAKING CHANGES

* **code-index:** the sealed generation format moves to revision 19. Revision-18 generations are refused as superseded and rebuilt from source once.
* **lcm:** LCM schema 14. Session stores at LCM schema 13 (every profile written since v1.0.0-beta.50) refuse session features as reset-required for the LCM component (found 13, required 14) until `tracedecay wipe --stale --yes` resets exactly those session stores. LCM-created sessions carry their store's project or profile scope.
* **code-index:** `code_graph_serving` gains the `warming` state. Clients treating every state other than `ready` as unactivated should treat `warming` as activated. The TypeScript SDK moves to 0.15.0.
* **lsp:** test-run expansion handles move to schema version 2 and handles issued before the upgrade are denied. Projections for a project with no recorded run defer with managed-test-run-unrecorded, and a run the daemon never settled defers with managed-test-run-abandoned, instead of managed-test-run-frontier-expired.
* **sdk:** CodeIndexFreshnessCoverageV1 gains partial_omitted_sources, which a fresh generation reports when its snapshot omits unrepresentable or privacy-withheld sources; such a read is still current. Worktree freshness gains omitted_sources and tracedecay_files gains worktree_omitted_sources. The sealed code-index format moves to revision 18, so existing generations rebuild from source. The TypeScript SDK moves to 0.13.0.
* **mcp:** RequestCostReceiptV1 and the tracedecay_cost trailer carry a required catalog_symbols count; previously recorded receipts without it no longer decode.

### Features

* **remote:** publish the first writer authority via the daemon ([#2857](https://github.com/ScriptedAlchemy/tracedecay/issues/2857)) ([282a0c7](https://github.com/ScriptedAlchemy/tracedecay/commit/282a0c704c874efafbee8d8525230368a88dab47))


### Bug Fixes

* **automation:** type backend failures at their source ([#2831](https://github.com/ScriptedAlchemy/tracedecay/issues/2831)) ([03c04f1](https://github.com/ScriptedAlchemy/tracedecay/commit/03c04f149d393b3cac49b9764b4b9316fc7362fd))
* **capture:** remove stale synthesized-id import ([06b56fd](https://github.com/ScriptedAlchemy/tracedecay/commit/06b56fd0f790bc8fc4ebc54b5a5d2d7a6ec7a3e8))
* **ci:** keep vendored dependency artifacts in rust-cache ([#2920](https://github.com/ScriptedAlchemy/tracedecay/issues/2920)) ([b45a7c7](https://github.com/ScriptedAlchemy/tracedecay/commit/b45a7c713279d2fb6da62e0b8caa1e8d0b4e72c5))
* **ci:** make hosted Hauler lanes pass on a sandboxed ARM host ([#2924](https://github.com/ScriptedAlchemy/tracedecay/issues/2924)) ([a328d34](https://github.com/ScriptedAlchemy/tracedecay/commit/a328d34f6c3b4cb9c7532b872c2e95d0c0b6f248))
* **cli:** remote spawn_blocking and LCM reset remedy ([555db0e](https://github.com/ScriptedAlchemy/tracedecay/commit/555db0e4dcc0230b80155b503a818659ada50e41))
* **cli:** run remote blocking client off async runtime ([de21493](https://github.com/ScriptedAlchemy/tracedecay/commit/de21493d3204887f5f3c3597126722ac1bba67a1)), closes [#2808](https://github.com/ScriptedAlchemy/tracedecay/issues/2808) [#2805](https://github.com/ScriptedAlchemy/tracedecay/issues/2805)
* **cli:** serialize owner heap deletion with thread teardown ([#2863](https://github.com/ScriptedAlchemy/tracedecay/issues/2863)) ([a08ceeb](https://github.com/ScriptedAlchemy/tracedecay/commit/a08ceeb7aab66a4fa8d5d4bc9c3ac5282d4557d5))
* **cli:** wipe all profile state and census refused ledgers ([#2915](https://github.com/ScriptedAlchemy/tracedecay/issues/2915)) ([2ad49b5](https://github.com/ScriptedAlchemy/tracedecay/commit/2ad49b55e3d175ba90f01792461925b9f8a85b72))
* **code-index:** authenticate base pages before allocation ([5744b5e](https://github.com/ScriptedAlchemy/tracedecay/commit/5744b5e0a52ff6c0f17580ccdc3dc9cf09d11738))
* **code-index:** bound page reads and endpoint admission ([832b16c](https://github.com/ScriptedAlchemy/tracedecay/commit/832b16c19c328a224e7b9ed5e6dbc0765208c9a3))
* **code-index:** carry non-UTF-8 status changes byte-exact ([6343b79](https://github.com/ScriptedAlchemy/tracedecay/commit/6343b79bf99cac2904d9f7e42887209bcf1b37ed))
* **code-index:** compile resolution gauge only with hotpath ([21be3b3](https://github.com/ScriptedAlchemy/tracedecay/commit/21be3b3476f929a421cb2a93983f842bc872358c))
* **code-index:** disclose call sites relations cannot bind ([#2922](https://github.com/ScriptedAlchemy/tracedecay/issues/2922)) ([0ea316b](https://github.com/ScriptedAlchemy/tracedecay/commit/0ea316b25a8c0883dd589e73cce7d8e95268cc96))
* **code-index:** end every seat wait through one authority ([#2823](https://github.com/ScriptedAlchemy/tracedecay/issues/2823)) ([60fce0d](https://github.com/ScriptedAlchemy/tracedecay/commit/60fce0d848f411fbcdf329d0cf1a87afe23f5eef))
* **code-index:** expose page footprint emission ([6110242](https://github.com/ScriptedAlchemy/tracedecay/commit/6110242402c55842fb7f83ca99f09eae0e589e63))
* **code-index:** keep predecessor through failed decode ([6e24cea](https://github.com/ScriptedAlchemy/tracedecay/commit/6e24cea1069673ba9da54f2c916c8f792a7cf5e9))
* **code-index:** keep predecessor through failed decode ([4fd8349](https://github.com/ScriptedAlchemy/tracedecay/commit/4fd83496557939e5176b29b62c17890d4171ea1b))
* **code-index:** preserve sparse evidence on older Git ([#2869](https://github.com/ScriptedAlchemy/tracedecay/issues/2869)) ([6f99af4](https://github.com/ScriptedAlchemy/tracedecay/commit/6f99af4a6f67d22111ac5d524ab1dfa4a4efccff))
* **code-index:** publish failed mounts through status ([10e84bf](https://github.com/ScriptedAlchemy/tracedecay/commit/10e84bf6ae8bb5b5741249a85a81a80d1509a345))
* **code-index:** publish failed mounts through status ([3c6389a](https://github.com/ScriptedAlchemy/tracedecay/commit/3c6389a5ef51909eb69b67713f4bac24f60c5c40))
* **code-index:** record unrepresentable Git paths as omitted sources ([8b817f6](https://github.com/ScriptedAlchemy/tracedecay/commit/8b817f65b7b0a8af57061719bc885c1e6a4915da)), closes [#2721](https://github.com/ScriptedAlchemy/tracedecay/issues/2721)
* **code-index:** release superseded predecessor seat ([#2826](https://github.com/ScriptedAlchemy/tracedecay/issues/2826)) ([c7ac4cd](https://github.com/ScriptedAlchemy/tracedecay/commit/c7ac4cd4ec4125fca31318114d97aa6c69258dfd))
* **code-index:** replay the published generation over an older head ([#2927](https://github.com/ScriptedAlchemy/tracedecay/issues/2927)) ([730026c](https://github.com/ScriptedAlchemy/tracedecay/commit/730026ca9560ec7e94da1ee80f9299641df15592))
* **code-index:** report a released graph as warming ([#2910](https://github.com/ScriptedAlchemy/tracedecay/issues/2910)) ([9478068](https://github.com/ScriptedAlchemy/tracedecay/commit/94780683cb3d88988fe12ac1421ffb5ca808bf3e))
* **code-index:** retain static admission identity ([d232ee7](https://github.com/ScriptedAlchemy/tracedecay/commit/d232ee7727f77fe3526ddd75a77182f7d7f2edc9))
* **code-index:** share emitted page footprints ([db57391](https://github.com/ScriptedAlchemy/tracedecay/commit/db57391771a9d9c30d435cf02c2a34eea93a2439))
* **code-index:** surface mount failures across waiters ([16cd132](https://github.com/ScriptedAlchemy/tracedecay/commit/16cd132ec257bc1b4526b3b99e9161ce507b0107))
* **code-index:** verify independent graph page segments ([36d7320](https://github.com/ScriptedAlchemy/tracedecay/commit/36d732095bd4687a561d14066539ab7ff3015f0d))
* **code-index:** wait for memory without renewing or self-waking ([#2938](https://github.com/ScriptedAlchemy/tracedecay/issues/2938)) ([f064d6c](https://github.com/ScriptedAlchemy/tracedecay/commit/f064d6c3e26bcb63a8b9331c95624cf7033d1ae9))
* **code-index:** wait out a held store lock on follow-ups ([1db05cb](https://github.com/ScriptedAlchemy/tracedecay/commit/1db05cb262a8e8a4ad2b4e00420b41544776a9e1))
* **code-index:** wait out a held store lock on follow-ups ([e0fb1eb](https://github.com/ScriptedAlchemy/tracedecay/commit/e0fb1ebe824c34312318d3322d7b0b90144e1912)), closes [#2797](https://github.com/ScriptedAlchemy/tracedecay/issues/2797)
* **code-index:** wait out in-flight mount retries in readiness ([4543a4d](https://github.com/ScriptedAlchemy/tracedecay/commit/4543a4dbca4ba7fbbc40a6c78f74a3e802395bce))
* **code-index:** wait within the read budget for a graph re-warm ([#2942](https://github.com/ScriptedAlchemy/tracedecay/issues/2942)) ([482b179](https://github.com/ScriptedAlchemy/tracedecay/commit/482b179aaeb4df0c2921b0898b22653619b62831))
* **code-index:** withdraw unsafe carried lexical artifacts ([2d27d53](https://github.com/ScriptedAlchemy/tracedecay/commit/2d27d53ceb8ec9ef996c393c7db4d1b7ea3f9109))
* **codex:** capture tool-call arguments so commands are findable ([#2899](https://github.com/ScriptedAlchemy/tracedecay/issues/2899)) ([9df726f](https://github.com/ScriptedAlchemy/tracedecay/commit/9df726f024f367f0c11df9f85fc74c4d29c796c6))
* **daemon:** control only the systemd unit this profile owns ([#2931](https://github.com/ScriptedAlchemy/tracedecay/issues/2931)) ([60f4b93](https://github.com/ScriptedAlchemy/tracedecay/commit/60f4b93d4ed53f508f4cf0c5d2ca1a896460d221)), closes [#2919](https://github.com/ScriptedAlchemy/tracedecay/issues/2919)
* **daemon:** derive owner session-store admission from tool declarations ([d730bc2](https://github.com/ScriptedAlchemy/tracedecay/commit/d730bc20bf0bf8656b8152801aad7d6d53d1ec2e))
* **daemon:** derive session-store admission from tool declarations ([ee5fca1](https://github.com/ScriptedAlchemy/tracedecay/commit/ee5fca1b3456bb56485ca4dc93da18befca075be))
* **daemon:** drop the unreachable read-only open fallback ([11d0a36](https://github.com/ScriptedAlchemy/tracedecay/commit/11d0a3686f306284ad4285319f3b09b764fd3bb6))
* **daemon:** finish typed project-open classification ([687ee4c](https://github.com/ScriptedAlchemy/tracedecay/commit/687ee4c87dd452da96f1bf5c9b2af8849ce6eeae))
* **daemon:** type project-open and tool error classification ([c97198b](https://github.com/ScriptedAlchemy/tracedecay/commit/c97198b08f05e302d810e494d74f114d7ffbecde))
* **daemon:** type project-open errors and classify tool errors ([95a78ac](https://github.com/ScriptedAlchemy/tracedecay/commit/95a78ac20f27829ec4af2e03d4a33d1728cc1ec0))
* **dashboard:** name the opening publication test slot ([9064ff7](https://github.com/ScriptedAlchemy/tracedecay/commit/9064ff7716f6fd632686a6a6ec1469d3344fe12f))
* **dashboard:** publish session authorities from project open ([3cd1bb9](https://github.com/ScriptedAlchemy/tracedecay/commit/3cd1bb98c6b1bcc7d3356c61335e2fb434e70364))
* **dashboard:** publish session authorities from project open ([e80d5fc](https://github.com/ScriptedAlchemy/tracedecay/commit/e80d5fc876c3bb2d35a68eeb855b435eafecffa8))
* **dashboard:** show failed-mount retry command ([17f8f11](https://github.com/ScriptedAlchemy/tracedecay/commit/17f8f11904c728950c562b9abc8f651717cd03e5))
* **dashboard:** treat omitted-source coverage as current ([3b7f846](https://github.com/ScriptedAlchemy/tracedecay/commit/3b7f846ed17adb57a71bb2defa29b077ad793f6d))
* **doctor:** keep the live runtime finding healthy ([#2917](https://github.com/ScriptedAlchemy/tracedecay/issues/2917)) ([f69f94d](https://github.com/ScriptedAlchemy/tracedecay/commit/f69f94db1b10303f85e219cf9cbf773bffe2d6e4))
* **fs:** restore stamp-granularity settling reverted by [#2957](https://github.com/ScriptedAlchemy/tracedecay/issues/2957) ([#2967](https://github.com/ScriptedAlchemy/tracedecay/issues/2967)) ([6e9e71c](https://github.com/ScriptedAlchemy/tracedecay/commit/6e9e71ceed2f4c1cce1335faedb9f7ef46b5c835))
* **fs:** settle cached stat identities by stamp granularity ([#2955](https://github.com/ScriptedAlchemy/tracedecay/issues/2955)) ([8b6735b](https://github.com/ScriptedAlchemy/tracedecay/commit/8b6735b66e03f6b79bd74cd73fb250f1f3df4fb9))
* **global-db:** reset a refused profile authority on its own ([#2902](https://github.com/ScriptedAlchemy/tracedecay/issues/2902)) ([aa6af67](https://github.com/ScriptedAlchemy/tracedecay/commit/aa6af67cb39b4f82d5cab1e333c966db92a817c4))
* **graph-db:** bound pinned endpoint row reads ([0508ea0](https://github.com/ScriptedAlchemy/tracedecay/commit/0508ea0b117c6e1a8515af53252fe684a4084550))
* **graph-db:** seal string values over 64 KiB without panicking ([#2936](https://github.com/ScriptedAlchemy/tracedecay/issues/2936)) ([899e117](https://github.com/ScriptedAlchemy/tracedecay/commit/899e117302a0aff03383992594a10c623267b190)), closes [#2908](https://github.com/ScriptedAlchemy/tracedecay/issues/2908)
* **hooks:** bind spool checkpoints and appends to record content ([#2901](https://github.com/ScriptedAlchemy/tracedecay/issues/2901)) ([cfb7a52](https://github.com/ScriptedAlchemy/tracedecay/commit/cfb7a52b95576d153253b68be0cc868a1e3c3e3e))
* **hooks:** surface hook receipt drain failures on status ([#2833](https://github.com/ScriptedAlchemy/tracedecay/issues/2833)) ([007a6d5](https://github.com/ScriptedAlchemy/tracedecay/commit/007a6d59c432d35c4c69d46ab595583e8af44fa3))
* **hosts,sessions:** Hermes pycache cleanup and session test flakes ([4d02e1b](https://github.com/ScriptedAlchemy/tracedecay/commit/4d02e1bda3b58522a7f74fed3adf0f12561896b3))
* **hosts,sessions:** Hermes pycache cleanup and session test flakes ([0f4bd88](https://github.com/ScriptedAlchemy/tracedecay/commit/0f4bd88c170bdd5d6434896603e79da8c883ce61))
* **lcm:** retain shipped profile admission ([cf4b1a2](https://github.com/ScriptedAlchemy/tracedecay/commit/cf4b1a2f24d389597387830170a778e77a016efd))
* **lcm:** store LCM sessions under their store scope ([#2864](https://github.com/ScriptedAlchemy/tracedecay/issues/2864)) ([9431f86](https://github.com/ScriptedAlchemy/tracedecay/commit/9431f86b3154721a89109ad4df045808c07036fa))
* **lsp:** read managed test runs from their durable record ([d15dd4f](https://github.com/ScriptedAlchemy/tracedecay/commit/d15dd4fa040bcc8c10f6413e4ad83f47f077c3b8))
* **mcp:** bind files omissions to the served generation ([2edfa35](https://github.com/ScriptedAlchemy/tracedecay/commit/2edfa3506fea7607b21c0870c65082837197d234))
* **mcp:** classify response-handle errors by type ([4e366fd](https://github.com/ScriptedAlchemy/tracedecay/commit/4e366fd0eaadda7bf4d7a5ca08bfaf52ada1d189)), closes [#2796](https://github.com/ScriptedAlchemy/tracedecay/issues/2796)
* **mcp:** give tracedecay_files the code-index freshness reader ([41038da](https://github.com/ScriptedAlchemy/tracedecay/commit/41038dae41bbd0d02373a1517fc5c9db2abbd4c8))
* **mcp:** probe freshness where every graph read is served ([#2921](https://github.com/ScriptedAlchemy/tracedecay/issues/2921)) ([3e91b3f](https://github.com/ScriptedAlchemy/tracedecay/commit/3e91b3f0a30aec6eb48a9d91e8c13d590f65f850))
* **mcp:** refresh daemon-routed reads ([78ad299](https://github.com/ScriptedAlchemy/tracedecay/commit/78ad2991ceaa6bc47de5f826cc42e46ab222f6dc))
* **mcp:** refresh routed project reads ([e28e53b](https://github.com/ScriptedAlchemy/tracedecay/commit/e28e53ba3639860aadb25c6ebd30160f25ae64c5))
* **memory:** resample unthrottled after allocator trim ([#2859](https://github.com/ScriptedAlchemy/tracedecay/issues/2859)) ([cdf251a](https://github.com/ScriptedAlchemy/tracedecay/commit/cdf251a4f961d6553cb9d4f4c62d59937d0e0f2a))
* **memory:** retain cgroup pressure after allocator trim ([e969511](https://github.com/ScriptedAlchemy/tracedecay/commit/e969511e7fab66eaef1b692241520a09fbde93f2))
* **memory:** retain cgroup pressure after allocator trim ([1bdded9](https://github.com/ScriptedAlchemy/tracedecay/commit/1bdded9c76efab083e1d74f7c3a3500d936ee32a))
* **opencode:** bound hook child lifetime and cancel on disposal ([09e6fd3](https://github.com/ScriptedAlchemy/tracedecay/commit/09e6fd311eeac4df0a66b0dc2839ac355f0c83db))
* **opencode:** complete unsupported LSP removal ([6a38fe2](https://github.com/ScriptedAlchemy/tracedecay/commit/6a38fe24ba39f3e189f52fa54f8b6795b73da3a8))
* **opencode:** diagnose legacy registrations without native MCP ([6003e9e](https://github.com/ScriptedAlchemy/tracedecay/commit/6003e9ea57b1a4664b55690b66cdc3b47e3d7fc7))
* **opencode:** evict empty guidance queues before pending feedback ([dabaa02](https://github.com/ScriptedAlchemy/tracedecay/commit/dabaa02aba07d25b18a1726849e0f7a68c844dcc))
* **opencode:** isolate Core migration and bound session guidance ([85c0fcf](https://github.com/ScriptedAlchemy/tracedecay/commit/85c0fcf9d5753b17bc7b3ac0d0ece248e6fd0f82))
* **opencode:** retain in-flight guidance until hook settlement ([4fb6b29](https://github.com/ScriptedAlchemy/tracedecay/commit/4fb6b2979416401c1a25604c13b4775036cfaceb))
* **opencode:** retain legacy migration detection ([e801851](https://github.com/ScriptedAlchemy/tracedecay/commit/e801851d8359c369b04c75915598abb771056154))
* **opencode:** transfer hook ownership when sessions move ([8ac6b83](https://github.com/ScriptedAlchemy/tracedecay/commit/8ac6b83a96afa3357c03ef95426956a23b1ceb71))
* **privacy:** redact escaped structured credentials ([907b8ee](https://github.com/ScriptedAlchemy/tracedecay/commit/907b8ee6331ac7ae286d18178f70834362cc6132))
* **privacy:** redact JSON and TOML values at their parser spans ([472b3a5](https://github.com/ScriptedAlchemy/tracedecay/commit/472b3a57a7766c15f99f7ad06adfbfe0b280a18b))
* **privacy:** redact structured secrets at parser spans ([c6c2359](https://github.com/ScriptedAlchemy/tracedecay/commit/c6c235938b6ca6e74b8f78ea2f446df2ea3e9dda))
* **privacy:** scan decoded root array scalars ([3750ffc](https://github.com/ScriptedAlchemy/tracedecay/commit/3750ffc867a40ac06c428a6bd0a7d2b451ed5c3c))
* **project:** normalize profile roots before shard admission ([89d5942](https://github.com/ScriptedAlchemy/tracedecay/commit/89d594281715f3ab9c70f1483de4d6b17f733b48))
* **project:** normalize profile roots before shard admission ([8d35880](https://github.com/ScriptedAlchemy/tracedecay/commit/8d358801cff1d7b7455e9e2215958a5c550cf6fd))
* **project:** use daemon identity path authority ([d20fa95](https://github.com/ScriptedAlchemy/tracedecay/commit/d20fa95638d6091cca525c59d07017cd09b15bd2))
* **query:** witness artifact restores only on settled ctime ([#2954](https://github.com/ScriptedAlchemy/tracedecay/issues/2954)) ([ed324f1](https://github.com/ScriptedAlchemy/tracedecay/commit/ed324f14cd062f33621cb2c11a64993f6666729d))
* **rusqlite-runtime:** reply to exact SQL after recording telemetry ([#2937](https://github.com/ScriptedAlchemy/tracedecay/issues/2937)) ([880ab70](https://github.com/ScriptedAlchemy/tracedecay/commit/880ab701ca29117972c95a25cda59b3dfe910d0a))
* **sessions:** bound workflow search by observation ([e065b17](https://github.com/ScriptedAlchemy/tracedecay/commit/e065b17ba03f6e11ee4a72be49822b151e763e12))
* **sessions:** coalesce search rows by observation ([3a1dba4](https://github.com/ScriptedAlchemy/tracedecay/commit/3a1dba4bee9f04708f6c80705d76662dcbccc50d))
* **sessions:** dedupe only goal facts rendered as goal rows ([ac1c77f](https://github.com/ScriptedAlchemy/tracedecay/commit/ac1c77f0d7d78e218fcfeafcf85a3aae3ff99b52))
* **sessions:** dedupe search rows by observation ([0a37d40](https://github.com/ScriptedAlchemy/tracedecay/commit/0a37d40172a40b0b65381830d3e62f0fcafdf63c))
* **sessions:** detect workflow-only predecessor state ([a63f375](https://github.com/ScriptedAlchemy/tracedecay/commit/a63f37580b75717870853b1e8cc7899871d84885))
* **sessions:** drop multi-output bookkeeping from occurrence persist ([b578761](https://github.com/ScriptedAlchemy/tracedecay/commit/b578761cbcb4da130a4c6ee3a2074a203ecf7bf8))
* **sessions:** finish canonical observation search ([3446fdd](https://github.com/ScriptedAlchemy/tracedecay/commit/3446fdddd8f8274b0ee4e2b75a334fde2e3a973a))
* **sessions:** finish Kimi state in the admitting pass ([#2845](https://github.com/ScriptedAlchemy/tracedecay/issues/2845)) ([f3cd493](https://github.com/ScriptedAlchemy/tracedecay/commit/f3cd493e8bb6b0308f1103551078030182c2fd79))
* **sessions:** iterate host-unrecorded tool names ([8403197](https://github.com/ScriptedAlchemy/tracedecay/commit/840319709ec6121265056a1623f2b56972463a21))
* **sessions:** keep workflow facts absent from transcript rows ([fe8ab61](https://github.com/ScriptedAlchemy/tracedecay/commit/fe8ab612b0375fbd5f070239060d974b457a9f54))
* **sessions:** make JSONL build gates one-shot in tests ([#2929](https://github.com/ScriptedAlchemy/tracedecay/issues/2929)) ([fa6678c](https://github.com/ScriptedAlchemy/tracedecay/commit/fa6678c8c31d7c4aa4d72cf7d2884230b492510f))
* **sessions:** order grouped workflow facts canonically ([469de67](https://github.com/ScriptedAlchemy/tracedecay/commit/469de6742ff134375ad90a1acb7a65f561f7b007))
* **sessions:** order projection identity by output ([6dc2f29](https://github.com/ScriptedAlchemy/tracedecay/commit/6dc2f299b85b4a4dd79c1b802f0fbdc182af19fb))
* **sessions:** project one searchable row per observation ([29c554f](https://github.com/ScriptedAlchemy/tracedecay/commit/29c554f08a8bc40758e3da9b190fc5a98ebe89b1))
* **sessions:** project snapshot-host task location into session metadata ([#2900](https://github.com/ScriptedAlchemy/tracedecay/issues/2900)) ([ad14e40](https://github.com/ScriptedAlchemy/tracedecay/commit/ad14e4030e075f40e7bd9bed6ba16866eb0dd56e))
* **sessions:** rebuild shipped message projections ([48ffb71](https://github.com/ScriptedAlchemy/tracedecay/commit/48ffb713c4433415675904f2ca0c8ef5558cf693))
* **sessions:** replay an applied relation receipt on retry ([4fe17ab](https://github.com/ScriptedAlchemy/tracedecay/commit/4fe17ab291b2b8462c0dc1c3dc3a99eac5844d5c))
* **sessions:** replay an applied relation receipt on retry ([9b56781](https://github.com/ScriptedAlchemy/tracedecay/commit/9b56781f9f465e82894645f97e17a6a4937b1111))
* **sessions:** restore codex rows and AND workflow search ([#2926](https://github.com/ScriptedAlchemy/tracedecay/issues/2926)) ([9bf64e1](https://github.com/ScriptedAlchemy/tracedecay/commit/9bf64e18387caa5730760a1a3eef826ecaceb79f))
* **sessions:** retain deduplicated goal observations ([b746fcd](https://github.com/ScriptedAlchemy/tracedecay/commit/b746fcd7a06af430a639b3481cd43c27867ef99c))
* **sessions:** retain matched workflow metadata ([f1155df](https://github.com/ScriptedAlchemy/tracedecay/commit/f1155df33825a2c53145f57860b58af035a021af))
* **sessions:** return one search row per observation ([05be81d](https://github.com/ScriptedAlchemy/tracedecay/commit/05be81db0d8991d6d1151cdd26c91f29cbf561a4))
* **sessions:** type grouped workflow results ([257b309](https://github.com/ScriptedAlchemy/tracedecay/commit/257b309da213ef42d55f78da6703503c27efc856))
* **store-runtime:** census every project sessions store up front ([#2913](https://github.com/ScriptedAlchemy/tracedecay/issues/2913)) ([ea5f7b0](https://github.com/ScriptedAlchemy/tracedecay/commit/ea5f7b0ac9bbb4c5b7768d4ce9975d47f3c21a48)), closes [#2898](https://github.com/ScriptedAlchemy/tracedecay/issues/2898)
* **store-runtime:** clear clippy findings in seal graph build ([2c6ae6b](https://github.com/ScriptedAlchemy/tracedecay/commit/2c6ae6bbbf1d5695f43be2eeb4df146146fc8579))
* **tests:** make flake checks signal-driven ([0e2bdbf](https://github.com/ScriptedAlchemy/tracedecay/commit/0e2bdbf39643f59ae8bf220e0802b7a152f4dc7d))
* **tests:** make load-sensitive flake checks signal-driven ([a69c802](https://github.com/ScriptedAlchemy/tracedecay/commit/a69c8022c5b1665d930ddc02278a25142772efb3))
* **tests:** remove load-sensitive flake assertions ([2f62549](https://github.com/ScriptedAlchemy/tracedecay/commit/2f625499881fff3bdd183e688d4aa67af1cdaf55))
* **windows:** link mimalloc and build grammars as UTF-8 on MSVC ([#2896](https://github.com/ScriptedAlchemy/tracedecay/issues/2896)) ([ecde2a7](https://github.com/ScriptedAlchemy/tracedecay/commit/ecde2a7a26061883a99a1a53c270b42c31bcc4fd))


### Performance Improvements

* **code-index:** admit the selected graph page plan ([a7ba768](https://github.com/ScriptedAlchemy/tracedecay/commit/a7ba7685f4fde4ffe9e37fd691e0fb13ed2dc1fc))
* **code-index:** bound graph builds by streamed pages ([603e33a](https://github.com/ScriptedAlchemy/tracedecay/commit/603e33ab3f92b8a9ebe25d891f5999597457a970))
* **code-index:** content-address graph output pages ([5f5aa94](https://github.com/ScriptedAlchemy/tracedecay/commit/5f5aa945f13ee33a85ff8aa4b8f2669420ea41df))
* **code-index:** materialize only changed refresh pages ([952a2fa](https://github.com/ScriptedAlchemy/tracedecay/commit/952a2fa0bba92a7a0d1a8306bfe0db9eb83b462e))
* **code-index:** read each sealed segment once per text build ([#2943](https://github.com/ScriptedAlchemy/tracedecay/issues/2943)) ([dcbf5e8](https://github.com/ScriptedAlchemy/tracedecay/commit/dcbf5e8aa6de5669b7c2fb4537b4e59cef9728c4))
* **code-index:** read only changed graph pages ([55abc94](https://github.com/ScriptedAlchemy/tracedecay/commit/55abc948955859a1cb735753b16b92c33c6f9649))
* **code-index:** reuse changed resolution outputs ([cbbbf69](https://github.com/ScriptedAlchemy/tracedecay/commit/cbbbf693c13970e2855da53a1d10edd5c45e057b))
* **code-index:** reuse unchanged graph page segments ([da2aa88](https://github.com/ScriptedAlchemy/tracedecay/commit/da2aa88f67cab049e4b5d310a74212c510787bf4))
* **code-index:** seal cross-file evidence per file ([#2951](https://github.com/ScriptedAlchemy/tracedecay/issues/2951)) ([455d41d](https://github.com/ScriptedAlchemy/tracedecay/commit/455d41d37c022b8a0b333d8c4969bcbf1dabae56)), closes [#2906](https://github.com/ScriptedAlchemy/tracedecay/issues/2906)
* **code-index:** size streamed graph spill state ([2b20c78](https://github.com/ScriptedAlchemy/tracedecay/commit/2b20c7812646fd60d93877de8af626243d0d59fc))
* **code-index:** stream changed graph pages ([aecef2a](https://github.com/ScriptedAlchemy/tracedecay/commit/aecef2a6cff31ea3cbf25250cbd28de1bd0d740a))
* **global-db:** seek resumed audit suffixes by rowid range ([#2950](https://github.com/ScriptedAlchemy/tracedecay/issues/2950)) ([3b1dbdc](https://github.com/ScriptedAlchemy/tracedecay/commit/3b1dbdcc07c601f0f0401b39b9e8e12f57a78b02))
* **graph-db:** measure engine memory once per store epoch ([#2895](https://github.com/ScriptedAlchemy/tracedecay/issues/2895)) ([13c58ac](https://github.com/ScriptedAlchemy/tracedecay/commit/13c58ac350e2c67fba735d34af5f9670ab92c782))
* **graph-db:** point-read unchanged layer endpoints ([86f5214](https://github.com/ScriptedAlchemy/tracedecay/commit/86f52142c7fabf720ebaf6ba17f2d444e25e9664))
* **mcp:** read project-info symbols from the census ([f21f20e](https://github.com/ScriptedAlchemy/tracedecay/commit/f21f20e739981ed45fe8ba3a3afcafe2ae64b787))
* **rusqlite:** reuse the warmest reader connection first ([896d03f](https://github.com/ScriptedAlchemy/tracedecay/commit/896d03fc9097ca68c8a906d64bb44ed08feb872e))
* **rusqlite:** reuse the warmest reader connection first ([2092613](https://github.com/ScriptedAlchemy/tracedecay/commit/2092613f3666bf88cff607accff3e0849e8dbb99))
* **sessions:** carry JSONL resume digests, bound prior context ([#2837](https://github.com/ScriptedAlchemy/tracedecay/issues/2837)) ([796da2c](https://github.com/ScriptedAlchemy/tracedecay/commit/796da2c4e75a6201cd1a79ac813cb6829605cbbb))
* **sessions:** keep writer reads on covering-index paths ([#2928](https://github.com/ScriptedAlchemy/tracedecay/issues/2928)) ([163531f](https://github.com/ScriptedAlchemy/tracedecay/commit/163531fe6e9d49f70141a65e060e462eb92168a4))
* **store-runtime:** census only unadmitted session stores ([#2957](https://github.com/ScriptedAlchemy/tracedecay/issues/2957)) ([08f8fac](https://github.com/ScriptedAlchemy/tracedecay/commit/08f8fac109073a49604a26fd57ea13700d8d0d2e))
* **store-runtime:** size the writer page cache from the schema ([#2948](https://github.com/ScriptedAlchemy/tracedecay/issues/2948)) ([f0df9bc](https://github.com/ScriptedAlchemy/tracedecay/commit/f0df9bcb74f480814f931d22715c466dacbd5ce6))


### Build System

* **sdk:** move the TypeScript SDK to 0.13.0 ([ed40b09](https://github.com/ScriptedAlchemy/tracedecay/commit/ed40b09b81425ae28f54d2b43ffc22df00e54fb2))

## [1.0.0-beta.65](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.64...v1.0.0-beta.65) (2026-10-02)


### ⚠ BREAKING CHANGES

* **remote:** RemoteAuthorityUnavailableReasonV1 (and the dashboard RemoteAuthorityMissingReasonV1) gain writer_authority_unpublished, and a never-published authority now reports that reason instead of placement_unknown. The TypeScript SDK moves to 0.12.0.
* hook admission ledgers written before the group-commit log, and pre-ledger pending-work spools, are no longer imported; the daemon refuses them until `tracedecay wipe --stale --yes` resets them. A stale workflow placement digest is answered as a conflict with a workflow_placement_digest_stale detail instead of invalid_request, and conflict problems may carry a detail. The TypeScript SDK moves to 0.12.0.

### Bug Fixes

* **config:** report a corrupt profile config instead of defaults ([#2820](https://github.com/ScriptedAlchemy/tracedecay/issues/2820)) ([f2e1bc9](https://github.com/ScriptedAlchemy/tracedecay/commit/f2e1bc980ab48673dccb94e7f7d8310f7e118fee))
* **daemon:** publish the Git transaction owner with its authority ([#2817](https://github.com/ScriptedAlchemy/tracedecay/issues/2817)) ([d40430b](https://github.com/ScriptedAlchemy/tracedecay/commit/d40430b27b9b2597fa1c70009fd6994abdb7e703)), closes [#2612](https://github.com/ScriptedAlchemy/tracedecay/issues/2612)
* **doctor:** report stored settings the pin leaves unapplied ([#2813](https://github.com/ScriptedAlchemy/tracedecay/issues/2813)) ([838a4db](https://github.com/ScriptedAlchemy/tracedecay/commit/838a4dbc358a1c70e301e39ddda15e477b169639))
* **hermes:** deploy embed_proxy.py beside the plugin api ([#2800](https://github.com/ScriptedAlchemy/tracedecay/issues/2800)) ([3e3019d](https://github.com/ScriptedAlchemy/tracedecay/commit/3e3019d5dd21932d33f0cf875e6515f0202fe4fa))
* **maintenance:** keep a gone root's store while its owner lives ([#2821](https://github.com/ScriptedAlchemy/tracedecay/issues/2821)) ([baf7c24](https://github.com/ScriptedAlchemy/tracedecay/commit/baf7c24f3ee64b7d6bd5a435d1e05332ebe76be8))
* **memory:** collect owner-heap pages on scope leave ([#2803](https://github.com/ScriptedAlchemy/tracedecay/issues/2803)) ([2b0c4d9](https://github.com/ScriptedAlchemy/tracedecay/commit/2b0c4d9b7af235f7ff59bb31b2e2459b62094e8a)), closes [#2490](https://github.com/ScriptedAlchemy/tracedecay/issues/2490)
* **remote:** type the unpublished writer authority state ([#2818](https://github.com/ScriptedAlchemy/tracedecay/issues/2818)) ([e4f0dca](https://github.com/ScriptedAlchemy/tracedecay/commit/e4f0dca4f4d8da6d6c4d2662379f134cc10a6ca6)), closes [#2710](https://github.com/ScriptedAlchemy/tracedecay/issues/2710)
* reset legacy hook ledgers and type stale placement digests ([#2816](https://github.com/ScriptedAlchemy/tracedecay/issues/2816)) ([964c3d7](https://github.com/ScriptedAlchemy/tracedecay/commit/964c3d752b3476c63abe2955f022d99a3e503b82))
* **rusqlite:** settle released readers before a checkpoint ([#2819](https://github.com/ScriptedAlchemy/tracedecay/issues/2819)) ([d363101](https://github.com/ScriptedAlchemy/tracedecay/commit/d3631013ca15d274e83cfcaa0cebb17091bcafcf))
* **sessions:** admit Vibe provider capture at the host facade ([#2812](https://github.com/ScriptedAlchemy/tracedecay/issues/2812)) ([001f59d](https://github.com/ScriptedAlchemy/tracedecay/commit/001f59d585becf91d72ef6262c52e19b01d242d3))
* **sessions:** classify store errors by type, not message text ([#2814](https://github.com/ScriptedAlchemy/tracedecay/issues/2814)) ([03afa2b](https://github.com/ScriptedAlchemy/tracedecay/commit/03afa2bd6ccb0660ae30c022499c928f7040f439))
* **status:** render a reset-required registry as its typed state ([#2806](https://github.com/ScriptedAlchemy/tracedecay/issues/2806)) ([d882e0f](https://github.com/ScriptedAlchemy/tracedecay/commit/d882e0ff780b9ae4ad6258442289c4b0dfd114dd))
* **store-runtime:** a seal retired mid-build is superseded ([#2822](https://github.com/ScriptedAlchemy/tracedecay/issues/2822)) ([134157d](https://github.com/ScriptedAlchemy/tracedecay/commit/134157dabe9490635a69d420e2dee7ef5e269f30))


### Performance Improvements

* **code-index:** seal cross-file edges for restore ([#2815](https://github.com/ScriptedAlchemy/tracedecay/issues/2815)) ([4f7b9db](https://github.com/ScriptedAlchemy/tracedecay/commit/4f7b9db60f4ffb11a08948a63d76d52382522907))

## [1.0.0-beta.64](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.63...v1.0.0-beta.64) (2026-10-01)


### ⚠ BREAKING CHANGES

* **sessions:** session-temporal stores written by earlier builds are refused until `tracedecay wipe --stale --yes` resets them.
* **graph-db:** the test-helpers release_staging_rows_for_relational_head surface now applies production receipt semantics.
* **global-db:** registries created by v1.0.0-beta.63 and earlier carry graph_scopes.db_relpath. The schema contract refuses that shape as the reset-required state for the "project registry" authority and leaves the table untouched. Upgrade to a release with [#2877](https://github.com/ScriptedAlchemy/tracedecay/issues/2877) and run `tracedecay wipe --stale --yes` to reset only the profile authority (`global.db`) instead of `tracedecay wipe --all --yes`. That loses the project registry, usage accounting and remote-deletion records; every project's code index, graph and memory stay, and the reset prints the `tracedecay init <path>` command that registers each project again. Session stores those releases wrote carry the same table: the daemon names every project sessions store up front, without opening its project, so the same single command resets them too (their session history is lost). The `db_relpath` field is removed from graph scopes in `projects context` JSON and the project_context MCP result.
* **global-db:** a registry whose code_projects table lacks the primary_root_platform, primary_root_bytes and primary_root_last_seen_at columns is no longer migrated in place. The daemon serves it in the reset-required state (authority "project registry"). With [#2877](https://github.com/ScriptedAlchemy/tracedecay/issues/2877), run `tracedecay wipe --stale --yes` to reset only the profile authority (`global.db`), then the printed `tracedecay init <path>` commands.
* **branch:** `tracedecay_status` `branch_diagnostics` no longer reports `serving_db_path`, `serving_db_exists`, `live_branch_db_path`, `live_branch_db_exists`, `nearest_tracked_ancestor_db_path`, `nearest_tracked_ancestor_db_exists`, nor per-branch `db_file`, `db_path`, `db_exists`, `size_bytes`, `parent_db_path`, `parent_db_exists` and `warnings`. The `tracedecay://branches` resource drops `db_file` and `size_bytes` and lists branches by name. `tracedecay branch list` no longer prints a per-branch size or `missing-db` flag. `branch-meta.json` is written without `db_file`; older binaries read such metadata as corrupt and fall back to single-store mode.
* **sessions:** Codex admission ignores cursors of the retired per-session source identity; stores that still carry them beside observation rows must be reset with `tracedecay wipe --stale --yes`.
* **contracts:** tracedecay_signature, tracedecay_derives and tracedecay_test_map refuse `id`; send `node_id`. LexicalFieldV1 no longer decodes snake_case variant names. @tracedecay/sdk is bumped to 0.11.0.
* **global-db:** TRACEDECAY_ENABLE_GLOBAL_DB is no longer read. Use TRACEDECAY_DISABLE_GLOBAL_DB=1 to disable global accounting; an ENABLE=1 no longer overrides it, and ENABLE=0 no longer disables it. The dashboard accounting mode no longer reports enabled_by_env.
* **sessions:** lcm_status reports payload_gc.last_gc_status as null for a store whose GC never recorded a status, instead of deriving ok/partial/failed from last_error; the next GC pass records it.
* **cli:** `tool --json` successes (and first-class commands such as `tracedecay git status --json`) print the MCP tool result with the typed result under `structuredContent` instead of the bare application envelope.
* **graph-db:** graph format 7. Sealed stores and replays from format 6 are superseded and rebuild cold; there is no migration.
* **cli:** `tracedecay tool --json` refusals from typed application tools and from pre-owner failures print the MCP tool result with the record at `structuredContent.problem` instead of an application envelope or an untyped `{"problem": ...}` object. The problem detail union gains `daemon_unreachable`, and `@tracedecay/sdk` is 0.11.0.
* **host-admission:** group-commit hook admission fsyncs ([#2685](https://github.com/ScriptedAlchemy/tracedecay/issues/2685))
* **code-index:** `tracedecay gitignore` is removed and exits as an unknown command. index.git_ignore.v1 is retired, the settings patch no longer accepts git_ignore, and tracedecay_admin_project no longer has a gitignore_status action (@tracedecay/sdk 0.11.0). index.exclude.v1 and index.include.v1 now decide which files the code index, grep, ast-grep search and unmounted-files walks see, applied at the next daemon start.
* **sessions:** release retention in micros; GC owner rows only ([#2680](https://github.com/ScriptedAlchemy/tracedecay/issues/2680))
* **sessions:** retention.observation.reclaim_superseded_cursor_advances is removed; ObservationRetentionReport drops cursor_advances_reclaimed, cursor_advances_before and cursor_advances_after; LcmRetentionReport drops raw_rows_before and raw_rows_after.

### Features

* **graph-db:** publish small refreshes as layered generations ([#2695](https://github.com/ScriptedAlchemy/tracedecay/issues/2695)) ([8be35c1](https://github.com/ScriptedAlchemy/tracedecay/commit/8be35c10222f3e563061b98c93652442f214238f))
* **sessions:** publish typed LCM convergence in status ([#2717](https://github.com/ScriptedAlchemy/tracedecay/issues/2717)) ([c0fe494](https://github.com/ScriptedAlchemy/tracedecay/commit/c0fe49493ee659896414cfd9dcffee10d4b5dfd6))


### Bug Fixes

* **cli:** one typed tool-result shape for every --json refusal ([#2690](https://github.com/ScriptedAlchemy/tracedecay/issues/2690)) ([dcf2fad](https://github.com/ScriptedAlchemy/tracedecay/commit/dcf2fad5e5c3fae9949c7fb22f3212785545586e))
* **cli:** print every tool --json answer as the tool result ([#2716](https://github.com/ScriptedAlchemy/tracedecay/issues/2716)) ([79b6931](https://github.com/ScriptedAlchemy/tracedecay/commit/79b69312c8b8a425d874059882cf79eabf7e74c7))
* **code-index:** classify retries by type, not error text ([#2708](https://github.com/ScriptedAlchemy/tracedecay/issues/2708)) ([605402f](https://github.com/ScriptedAlchemy/tracedecay/commit/605402f158602dbccd78dd5e75faead4967797cc))
* **code-index:** free captured sources once a pass lets them go ([#2778](https://github.com/ScriptedAlchemy/tracedecay/issues/2778)) ([4e3e1d6](https://github.com/ScriptedAlchemy/tracedecay/commit/4e3e1d6d21411244429fcb5d62d0af5c94412c7b))
* **code-index:** honor index exclude/include, drop gitignore ([#2514](https://github.com/ScriptedAlchemy/tracedecay/issues/2514)) ([57da1e8](https://github.com/ScriptedAlchemy/tracedecay/commit/57da1e89f2a081acfe02fca3cf47424aac31f066)), closes [#2377](https://github.com/ScriptedAlchemy/tracedecay/issues/2377)
* **code-index:** keep status on the committed generation ([#2760](https://github.com/ScriptedAlchemy/tracedecay/issues/2760)) ([b11bc4d](https://github.com/ScriptedAlchemy/tracedecay/commit/b11bc4d592ac7736f298ee6df69bde67dc8cfe6d))
* **code-index:** retry a held store lock on its release ([#2768](https://github.com/ScriptedAlchemy/tracedecay/issues/2768)) ([fb7f652](https://github.com/ScriptedAlchemy/tracedecay/commit/fb7f6520a97a0eb1ab43e03c01d7e8d7dcdfdfd5))
* **code-index:** serve first search while restart graph warms ([#2739](https://github.com/ScriptedAlchemy/tracedecay/issues/2739)) ([f66f8a3](https://github.com/ScriptedAlchemy/tracedecay/commit/f66f8a394a94ff679299c9797de022f51bffb60d))
* **config:** report uncompilable stored index patterns as findings ([#2728](https://github.com/ScriptedAlchemy/tracedecay/issues/2728)) ([e27b73d](https://github.com/ScriptedAlchemy/tracedecay/commit/e27b73d7aa298cbfaae5ea757ae999ef422cf0f0))
* **contracts:** drop the id and snake_case wire spelling aliases ([#2722](https://github.com/ScriptedAlchemy/tracedecay/issues/2722)) ([240c971](https://github.com/ScriptedAlchemy/tracedecay/commit/240c97196297dac1528256d14e9edd294b5d7722))
* **daemon-protocol:** let a delivered reply win over a failed probe ([#2686](https://github.com/ScriptedAlchemy/tracedecay/issues/2686)) ([bf0e1fe](https://github.com/ScriptedAlchemy/tracedecay/commit/bf0e1fe5442efed56f36f9be02d09fe79a8aca16))
* **daemon:** close stores in one teardown, drop capacity retry ([#2751](https://github.com/ScriptedAlchemy/tracedecay/issues/2751)) ([54fb091](https://github.com/ScriptedAlchemy/tracedecay/commit/54fb0911a9d34fa5b2c86a8562ea5cd5c646d86c)), closes [#2476](https://github.com/ScriptedAlchemy/tracedecay/issues/2476)
* **daemon:** join dropped observability drains at shutdown ([#2665](https://github.com/ScriptedAlchemy/tracedecay/issues/2665)) ([410e8f8](https://github.com/ScriptedAlchemy/tracedecay/commit/410e8f8fb93e529b7365328f7516e2cb241a209e))
* **daemon:** serve doctor report over reset-required stores ([#2711](https://github.com/ScriptedAlchemy/tracedecay/issues/2711)) ([5dc246d](https://github.com/ScriptedAlchemy/tracedecay/commit/5dc246d2e4c476c1124c7f60c6961b0cd3079e09))
* **dashboard:** answer the story curate fixture with its receipt ([#2701](https://github.com/ScriptedAlchemy/tracedecay/issues/2701)) ([3abbb8e](https://github.com/ScriptedAlchemy/tracedecay/commit/3abbb8e343d02f0144f2cecab4b8fc59d931c5fb))
* **doctor:** open the project a lone doctor asks about ([#2743](https://github.com/ScriptedAlchemy/tracedecay/issues/2743)) ([4624623](https://github.com/ScriptedAlchemy/tracedecay/commit/46246233c50e2e62b5cd05f378493889192f49d9)), closes [#2713](https://github.com/ScriptedAlchemy/tracedecay/issues/2713)
* **doctor:** report ingest refusals informationally ([#2681](https://github.com/ScriptedAlchemy/tracedecay/issues/2681)) ([dd092c2](https://github.com/ScriptedAlchemy/tracedecay/commit/dd092c283da0ea34e9ef03ac8b45f559ff8a88b1))
* **feedback:** publish the advisory mount's own typed state ([#2724](https://github.com/ScriptedAlchemy/tracedecay/issues/2724)) ([a908b62](https://github.com/ScriptedAlchemy/tracedecay/commit/a908b62d6d50e70564a4996df846e2c1de9a23a0))
* **feedback:** wait for a reopened generation's source proof ([#2668](https://github.com/ScriptedAlchemy/tracedecay/issues/2668)) ([03ba683](https://github.com/ScriptedAlchemy/tracedecay/commit/03ba683fbcbdc4c6f090a6688c966476966a5496))
* **hooks:** keep hook spool locks free of durability barriers ([#2732](https://github.com/ScriptedAlchemy/tracedecay/issues/2732)) ([654d88d](https://github.com/ScriptedAlchemy/tracedecay/commit/654d88db174d4026c9e9b29fc52a21ded1607cc8))
* **hooks:** never fail a delivered hook on its receipt spool ([#2698](https://github.com/ScriptedAlchemy/tracedecay/issues/2698)) ([833a46c](https://github.com/ScriptedAlchemy/tracedecay/commit/833a46c08aa97d5f6079da1a275c4f8d5052ef4c))
* **hooks:** wake the drain when a delivery receipt is published ([#2759](https://github.com/ScriptedAlchemy/tracedecay/issues/2759)) ([3114485](https://github.com/ScriptedAlchemy/tracedecay/commit/3114485194db15661a22adb2fcc1f56cdf0bbcbd))
* **hosts:** report ETXTBSY spawn refusals on the first attempt ([#2719](https://github.com/ScriptedAlchemy/tracedecay/issues/2719)) ([72fa922](https://github.com/ScriptedAlchemy/tracedecay/commit/72fa9229977e20ad16be86471fe6065b520aadcb))
* **maintenance:** retire a removed worktree's scheduler first ([#2725](https://github.com/ScriptedAlchemy/tracedecay/issues/2725)) ([f528565](https://github.com/ScriptedAlchemy/tracedecay/commit/f528565d074f72d1acb45808de678c554a68bdfc))
* **mcp:** pin lcm convergence and schema template key ([#2758](https://github.com/ScriptedAlchemy/tracedecay/issues/2758)) ([bdd8a97](https://github.com/ScriptedAlchemy/tracedecay/commit/bdd8a974498d3dcd42b93c532473cd25d856c5c8)), closes [#2749](https://github.com/ScriptedAlchemy/tracedecay/issues/2749) [#2753](https://github.com/ScriptedAlchemy/tracedecay/issues/2753)
* **memory:** allocate SQLite and tree-sitter from mimalloc ([#2773](https://github.com/ScriptedAlchemy/tracedecay/issues/2773)) ([c36fa64](https://github.com/ScriptedAlchemy/tracedecay/commit/c36fa642c06879d26dc7ff3b4f1872eaa94b98f0))
* **memory:** charge and release the retained parse pool ([#2775](https://github.com/ScriptedAlchemy/tracedecay/issues/2775)) ([aa1e2d5](https://github.com/ScriptedAlchemy/tracedecay/commit/aa1e2d5b00e774f4049ba7c9faa053ff1976c3f5))
* **memory:** charge resident owner pages, admit headroom ([#2790](https://github.com/ScriptedAlchemy/tracedecay/issues/2790)) ([962897f](https://github.com/ScriptedAlchemy/tracedecay/commit/962897f01272862e215b94d2879725587ea33870)), closes [#2490](https://github.com/ScriptedAlchemy/tracedecay/issues/2490)
* **memory:** keep refresh survivors out of indexing worker heaps ([#2784](https://github.com/ScriptedAlchemy/tracedecay/issues/2784)) ([a29f123](https://github.com/ScriptedAlchemy/tracedecay/commit/a29f1235f9519cd8e0d70933c8328e58437b54de))
* **memory:** release idle thread heaps, charge graph owner pages ([#2727](https://github.com/ScriptedAlchemy/tracedecay/issues/2727)) ([f5b938b](https://github.com/ScriptedAlchemy/tracedecay/commit/f5b938b26f7097fb5e65717eb2319c73e0a62f56))
* **memory:** return idle index workers' heaps and drop built sources ([#2661](https://github.com/ScriptedAlchemy/tracedecay/issues/2661)) ([154a0eb](https://github.com/ScriptedAlchemy/tracedecay/commit/154a0eb604eed02a6fcb53bf82b72f8a06661f48))
* **memory:** wake refused work on the release it waits on ([#2771](https://github.com/ScriptedAlchemy/tracedecay/issues/2771)) ([7b364c8](https://github.com/ScriptedAlchemy/tracedecay/commit/7b364c8e7c2613edb530f796dfe7eec2e671b4ba))
* **runtime-core:** share in-flight checkout topology walks ([#2726](https://github.com/ScriptedAlchemy/tracedecay/issues/2726)) ([d06b068](https://github.com/ScriptedAlchemy/tracedecay/commit/d06b0688ca104401df709afdb1add51475adb8ad))
* **sessions:** converge Claude rotation and invalid frames ([#2788](https://github.com/ScriptedAlchemy/tracedecay/issues/2788)) ([daf93e0](https://github.com/ScriptedAlchemy/tracedecay/commit/daf93e078cb990ff92bcb6974fbbb961de5029c6)), closes [#2780](https://github.com/ScriptedAlchemy/tracedecay/issues/2780) [#2781](https://github.com/ScriptedAlchemy/tracedecay/issues/2781) [#2782](https://github.com/ScriptedAlchemy/tracedecay/issues/2782)
* **sessions:** read only the source objects a capture names ([#2777](https://github.com/ScriptedAlchemy/tracedecay/issues/2777)) ([da62880](https://github.com/ScriptedAlchemy/tracedecay/commit/da62880a34c0de111bc86bbe42efe4be1332a52f))
* **sessions:** release retention in micros; GC owner rows only ([#2680](https://github.com/ScriptedAlchemy/tracedecay/issues/2680)) ([fff453b](https://github.com/ScriptedAlchemy/tracedecay/commit/fff453b19f09fcd5650431eb717f906b2a9403c3))
* **sessions:** resume replaced transcripts by prefix digest ([#2737](https://github.com/ScriptedAlchemy/tracedecay/issues/2737)) ([ca59a36](https://github.com/ScriptedAlchemy/tracedecay/commit/ca59a3659ac52495b77f85d5b655b638507b9ece)), closes [#2712](https://github.com/ScriptedAlchemy/tracedecay/issues/2712)
* **sessions:** skip converged Codex rollouts at discovery ([#2789](https://github.com/ScriptedAlchemy/tracedecay/issues/2789)) ([fa0bf83](https://github.com/ScriptedAlchemy/tracedecay/commit/fa0bf839dbec07ff02cf41bf96a1400bc9d98a89)), closes [#2787](https://github.com/ScriptedAlchemy/tracedecay/issues/2787)
* **sessions:** skip converged Pi and Kimi sessions at discovery ([#2791](https://github.com/ScriptedAlchemy/tracedecay/issues/2791)) ([e557275](https://github.com/ScriptedAlchemy/tracedecay/commit/e5572757e3871b97cadbd3089216a706a8592eda)), closes [#2787](https://github.com/ScriptedAlchemy/tracedecay/issues/2787)
* **sessions:** wait on capacity release instead of re-reading history ([#2779](https://github.com/ScriptedAlchemy/tracedecay/issues/2779)) ([3923a22](https://github.com/ScriptedAlchemy/tracedecay/commit/3923a22b636f98c5aa44747c2dabd1951708296e)), closes [#2774](https://github.com/ScriptedAlchemy/tracedecay/issues/2774)
* **store-runtime:** read seals without store or pool locks ([#2714](https://github.com/ScriptedAlchemy/tracedecay/issues/2714)) ([51aa2b8](https://github.com/ScriptedAlchemy/tracedecay/commit/51aa2b8968af3808beadf227b347861cb38aa436))
* **store-runtime:** type remote recovery fence interruptions ([#2718](https://github.com/ScriptedAlchemy/tracedecay/issues/2718)) ([1ecbdc2](https://github.com/ScriptedAlchemy/tracedecay/commit/1ecbdc26f72c75d54054c839085949567a2d1a2d))
* **test:** compile Windows check past unix-only helpers ([#2670](https://github.com/ScriptedAlchemy/tracedecay/issues/2670)) ([d01a884](https://github.com/ScriptedAlchemy/tracedecay/commit/d01a884765baee4858a5edd340f5d681a60b2dcd)), closes [#2663](https://github.com/ScriptedAlchemy/tracedecay/issues/2663)
* unwedge refresh joins and scope rollback under load ([#2677](https://github.com/ScriptedAlchemy/tracedecay/issues/2677)) ([0633913](https://github.com/ScriptedAlchemy/tracedecay/commit/0633913f0100b50bea9e74d81806b95c221e8d1f)), closes [#2667](https://github.com/ScriptedAlchemy/tracedecay/issues/2667)


### Performance Improvements

* **code-index:** re-resolve only references an edit can move ([#2770](https://github.com/ScriptedAlchemy/tracedecay/issues/2770)) ([a02c95a](https://github.com/ScriptedAlchemy/tracedecay/commit/a02c95a0d17a4c1114dfb6f4529fa2ba6e477e3b))
* **graph-db:** seal layers from a base row index ([#2754](https://github.com/ScriptedAlchemy/tracedecay/issues/2754)) ([363a5f7](https://github.com/ScriptedAlchemy/tracedecay/commit/363a5f7ca7e43e150a8d5fa55dd0c169e227d47b))
* **host-admission:** group-commit hook admission fsyncs ([#2685](https://github.com/ScriptedAlchemy/tracedecay/issues/2685)) ([73b0bf1](https://github.com/ScriptedAlchemy/tracedecay/commit/73b0bf1bcbe03597fd823e93c57c0b3f24b9c827))
* **runtime-core:** close idle stores concurrently at shutdown ([#2669](https://github.com/ScriptedAlchemy/tracedecay/issues/2669)) ([180200b](https://github.com/ScriptedAlchemy/tracedecay/commit/180200b89beb479a9e50fbc658a68393aa7e51b3))
* **sessions:** drive retention from cursors and candidates ([#2675](https://github.com/ScriptedAlchemy/tracedecay/issues/2675)) ([e3f179c](https://github.com/ScriptedAlchemy/tracedecay/commit/e3f179cdf4a600f530209d4855cf485a0c2eedc6))
* **sessions:** extend session generations, don't copy them ([#2761](https://github.com/ScriptedAlchemy/tracedecay/issues/2761)) ([9d91e64](https://github.com/ScriptedAlchemy/tracedecay/commit/9d91e647c1121aa2100a869267b5de034f3608ed))
* **sessions:** resume rewritten JSONL after the retained prefix ([#2767](https://github.com/ScriptedAlchemy/tracedecay/issues/2767)) ([3dfee41](https://github.com/ScriptedAlchemy/tracedecay/commit/3dfee4127eac3cc43b37f74f7af05fafff160d2b))
* **sessions:** skip codex rescans for unchanged rollouts ([#2786](https://github.com/ScriptedAlchemy/tracedecay/issues/2786)) ([c0af5d5](https://github.com/ScriptedAlchemy/tracedecay/commit/c0af5d585fa63a6fed15604597c68c04cb09ffb2))


### Code Refactoring

* **branch:** delete per-branch database residue ([#2731](https://github.com/ScriptedAlchemy/tracedecay/issues/2731)) ([d04b269](https://github.com/ScriptedAlchemy/tracedecay/commit/d04b26982e751c4256de74f786e8b9f3491bfd19))
* **global-db:** drop graph_scopes.db_relpath ([#2747](https://github.com/ScriptedAlchemy/tracedecay/issues/2747)) ([ae7bed2](https://github.com/ScriptedAlchemy/tracedecay/commit/ae7bed286b2a2b8758843205562ae858f4362426))
* **global-db:** drop in-place registry column migrations ([#2741](https://github.com/ScriptedAlchemy/tracedecay/issues/2741)) ([ccef776](https://github.com/ScriptedAlchemy/tracedecay/commit/ccef7768c69fe2b53844cd95f355845ab50ea5dd))
* **global-db:** one opt-out variable for global accounting ([#2723](https://github.com/ScriptedAlchemy/tracedecay/issues/2723)) ([3d79ba6](https://github.com/ScriptedAlchemy/tracedecay/commit/3d79ba6b762f988baabc0ff2a8ab6206239d44bc))
* **graph-db:** delete the test-only sealed receipt denial ([#2755](https://github.com/ScriptedAlchemy/tracedecay/issues/2755)) ([09d89e3](https://github.com/ScriptedAlchemy/tracedecay/commit/09d89e367dbe2b7654fe986a12fdc4c7a76308ef))
* **sessions:** delete surviving legacy session readers ([#2715](https://github.com/ScriptedAlchemy/tracedecay/issues/2715)) ([5514288](https://github.com/ScriptedAlchemy/tracedecay/commit/55142887d51d46217f4d14cd0b4bd22e60daa9c9))
* **sessions:** delete the Codex v1 source-cursor replay ([#2730](https://github.com/ScriptedAlchemy/tracedecay/issues/2730)) ([611207f](https://github.com/ScriptedAlchemy/tracedecay/commit/611207f41fa7ceb16ea741442b454492723d48e2))

## [1.0.0-beta.63](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.62...v1.0.0-beta.63) (2026-09-29)


### ⚠ BREAKING CHANGES

* **mcp:** a refusing MCP tool result, including `tracedecay tool --json` output, carries its typed problem record only at `structuredContent.problem`; the top-level `problem` member is removed.
* **query:** code_declaration, code_references, and code_type_definition refuse an unheld pinned generation as not_found_or_not_authorized (retry never) instead of answering unavailable.
* **sessions:** sessions import schedules historical catch-up and finishes as partial coverage with one deferred unit per store scope; it no longer waits for the pass or reports completed/timed_out. An empty session search during historical convergence answers stale instead of complete_zero.
* **mcp:** `tracedecay tool` refusal stderr is `<tool> refused the request (<code>): <message>`, and argument errors are `tool_arguments_invalid` invalid requests with a `--json` problem record. Retained-surface argument refusals answer JSON-RPC `-32602` with typed `data` instead of `-32603` with `cli_fallback`. Unknown ids, foreign scopes, invalid advisory document URIs, and an empty test-run history answer `not_found_or_not_authorized` / `invalid_request` with `retry: never` instead of a retryable `unavailable`.

### Bug Fixes

* **code-index:** discard superseded pending graph replays ([#2655](https://github.com/ScriptedAlchemy/tracedecay/issues/2655)) ([26e95dc](https://github.com/ScriptedAlchemy/tracedecay/commit/26e95dc77da3c7eb2d9c248557225ea9b8f466e3))
* **code-index:** let a refused refresh reclaim the serving graph ([#2631](https://github.com/ScriptedAlchemy/tracedecay/issues/2631)) ([5c04b5b](https://github.com/ScriptedAlchemy/tracedecay/commit/5c04b5b5e046f5464df86e5f2df1c1cacacc643f))
* **daemon:** ride out projectless mounting refusals in the CLI ([#2632](https://github.com/ScriptedAlchemy/tracedecay/issues/2632)) ([474d5c9](https://github.com/ScriptedAlchemy/tracedecay/commit/474d5c9900e10a34f9d3a0b39de6368c496e1e1c)), closes [#2559](https://github.com/ScriptedAlchemy/tracedecay/issues/2559)
* **mcp:** admit graph before affected-test session store check ([#2640](https://github.com/ScriptedAlchemy/tracedecay/issues/2640)) ([efa7d7c](https://github.com/ScriptedAlchemy/tracedecay/commit/efa7d7c21e3206019c17884daa711e9830fee279))
* **mcp:** carry tool problems only as structured content ([#2651](https://github.com/ScriptedAlchemy/tracedecay/issues/2651)) ([35fe79e](https://github.com/ScriptedAlchemy/tracedecay/commit/35fe79ea81716e9b3b3963f88807e3243d076ad7))
* **mcp:** type argument refusals and unknown-id answers ([#2517](https://github.com/ScriptedAlchemy/tracedecay/issues/2517)) ([a0b5987](https://github.com/ScriptedAlchemy/tracedecay/commit/a0b59878b5e3e0c94e1054d653b883b05d4cdeae))
* **memory:** charge the serving graph owners their real heap ([#2643](https://github.com/ScriptedAlchemy/tracedecay/issues/2643)) ([6bc1138](https://github.com/ScriptedAlchemy/tracedecay/commit/6bc1138bab1bc298659de19b1113ad47a73aafc5))
* **query:** refuse pinned generations the scope does not hold ([#2628](https://github.com/ScriptedAlchemy/tracedecay/issues/2628)) ([b677b00](https://github.com/ScriptedAlchemy/tracedecay/commit/b677b0080bcdb8e1dfca897ff0bcc0d643ade5a5))
* **sessions:** defer Codex import, search newest day first ([#2441](https://github.com/ScriptedAlchemy/tracedecay/issues/2441)) ([e786590](https://github.com/ScriptedAlchemy/tracedecay/commit/e786590526fa2564e2a33f807c527879ba200a68)), closes [#2512](https://github.com/ScriptedAlchemy/tracedecay/issues/2512) [#2390](https://github.com/ScriptedAlchemy/tracedecay/issues/2390)
* **sessions:** scope every session-store refusal to sessions ([#2648](https://github.com/ScriptedAlchemy/tracedecay/issues/2648)) ([d842ec3](https://github.com/ScriptedAlchemy/tracedecay/commit/d842ec399c7f26948ed96b68cc43ed1a7fb03fa3))
* **store-runtime:** cancel store opens at daemon shutdown ([#2644](https://github.com/ScriptedAlchemy/tracedecay/issues/2644)) ([8d4fd5e](https://github.com/ScriptedAlchemy/tracedecay/commit/8d4fd5e3b4682a0f20df7dfe14968eb838ac722a))


### Performance Improvements

* **global-db:** stop resumed audit rescanning projection tables ([#2653](https://github.com/ScriptedAlchemy/tracedecay/issues/2653)) ([cb1b0f6](https://github.com/ScriptedAlchemy/tracedecay/commit/cb1b0f68814b4c742bba3301b46001a342a7b90e))
* **sessions:** keep retention scans out of write transactions ([#2646](https://github.com/ScriptedAlchemy/tracedecay/issues/2646)) ([9606347](https://github.com/ScriptedAlchemy/tracedecay/commit/9606347c676adfc6a90bb574689aec3fffc61690))
* **sessions:** scale discovery and pending picks with new work ([#2639](https://github.com/ScriptedAlchemy/tracedecay/issues/2639)) ([fd451f3](https://github.com/ScriptedAlchemy/tracedecay/commit/fd451f30dde1d340dcfee37236fb2a3d61f50661))

## [1.0.0-beta.62](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.61...v1.0.0-beta.62) (2026-09-29)


### ⚠ BREAKING CHANGES

* **sessions:** session-store reset refusals name `tracedecay wipe --stale --yes` instead of `tracedecay wipe --all --yes`.
* **cli:** `tracedecay bench` and the `tracedecay_admin_project` `bench` action are removed; `@tracedecay/sdk` 0.9.0 drops `AdminProjectBenchV1`.
* **config:** per-project values of user.upload_enabled.v1, user.watcher_debounce_ms.v1 and user.extraction_timeout_secs.v1 are dropped from project snapshots; the profile store starts from the defaults (upload disabled). The dashboard's user settings now share the profile revision with the worker selection.
* **loom:** tracedecay_test_results drops the in-memory `generation` counter and adds session_id, started_at, finished_at, exit_code, passed, failed and ignored; affected-test runs report `ignored` and the terminal carries session_id; Loom events are a kind-tagged union with test_run. These types ship in `@tracedecay/sdk` 0.9.0.

### Features

* **loom:** record session-attributed test runs durably ([#2583](https://github.com/ScriptedAlchemy/tracedecay/issues/2583)) ([3c1dea4](https://github.com/ScriptedAlchemy/tracedecay/commit/3c1dea435c9f9d26875b7ca064fbcf82db431d2c))


### Bug Fixes

* **cli:** print whole typed results with one freshness reading ([#2576](https://github.com/ScriptedAlchemy/tracedecay/issues/2576)) ([8dbf767](https://github.com/ScriptedAlchemy/tracedecay/commit/8dbf767895950536490ff8c0d27c923730fb1984))
* **cli:** remove the unmounted bench command ([#2589](https://github.com/ScriptedAlchemy/tracedecay/issues/2589)) ([01eb8a6](https://github.com/ScriptedAlchemy/tracedecay/commit/01eb8a62ee251efd2eb3d4b3ae55a82c86e8b8ef))
* **code-extraction:** annotate #if attributes and TS fields ([a7200ad](https://github.com/ScriptedAlchemy/tracedecay/commit/a7200adc69c42ec0e2e130ceee61608c65e31e35))
* **code-extraction:** annotate #if attributes and TS fields ([1e4a099](https://github.com/ScriptedAlchemy/tracedecay/commit/1e4a0990e09aa54fb9410a4d74239b73f9b17d6b))
* **code-index:** bind Java overload calls by argument count ([#2601](https://github.com/ScriptedAlchemy/tracedecay/issues/2601)) ([697de61](https://github.com/ScriptedAlchemy/tracedecay/commit/697de61cf8fa4ec9541a57dac8c2c35501a22651))
* **code-index:** bind Rust calls in macros and in-file paths ([#2588](https://github.com/ScriptedAlchemy/tracedecay/issues/2588)) ([507d91c](https://github.com/ScriptedAlchemy/tracedecay/commit/507d91cb7415addd830b944afe4be16858b54add))
* **code-index:** drop wall budgets from load-sensitive waits ([#2600](https://github.com/ScriptedAlchemy/tracedecay/issues/2600)) ([7736848](https://github.com/ScriptedAlchemy/tracedecay/commit/7736848bb9967c70628619edbb6b11f8df0f3f4d))
* **code-index:** Go interface specs, Java lines, search display ([#2567](https://github.com/ScriptedAlchemy/tracedecay/issues/2567)) ([c11186f](https://github.com/ScriptedAlchemy/tracedecay/commit/c11186f51ea4aa6a3f931b324f049fccf7a4fdc4))
* **code-index:** plan the worker slab after the parent decode ([#2617](https://github.com/ScriptedAlchemy/tracedecay/issues/2617)) ([98c1eba](https://github.com/ScriptedAlchemy/tracedecay/commit/98c1eba5818a0d14f75e8d958b4811efc056f41c))
* **config:** resolve user settings from the profile store ([#2563](https://github.com/ScriptedAlchemy/tracedecay/issues/2563)) ([5c78d2b](https://github.com/ScriptedAlchemy/tracedecay/commit/5c78d2b6ee5462b2334534e3a3759560845215b2)), closes [#2498](https://github.com/ScriptedAlchemy/tracedecay/issues/2498)
* **daemon:** refuse first-touch enrollment from another build ([#2577](https://github.com/ScriptedAlchemy/tracedecay/issues/2577)) ([4cbd6bc](https://github.com/ScriptedAlchemy/tracedecay/commit/4cbd6bcc573ec4ff189b5d3af5bd880a978f83b3))
* **daemon:** retry a refused capacity retirement ([#2585](https://github.com/ScriptedAlchemy/tracedecay/issues/2585)) ([94c91d2](https://github.com/ScriptedAlchemy/tracedecay/commit/94c91d201422fa2fd6f11ce8fe3de70d258899ac)), closes [#2547](https://github.com/ScriptedAlchemy/tracedecay/issues/2547)
* **daemon:** serve cold-daemon reads once their owner is ready ([#2612](https://github.com/ScriptedAlchemy/tracedecay/issues/2612)) ([b896d9f](https://github.com/ScriptedAlchemy/tracedecay/commit/b896d9f8dbf46ef60dd652f6eb4ffc341bf5de25))
* **daemon:** tell a missing socket apart from the managed unit ([#2575](https://github.com/ScriptedAlchemy/tracedecay/issues/2575)) ([8de78a0](https://github.com/ScriptedAlchemy/tracedecay/commit/8de78a0b62a91c8595db4506bfe2368641436265))
* **hosts:** carry a host CLI refusal as the host's diagnosis ([#2573](https://github.com/ScriptedAlchemy/tracedecay/issues/2573)) ([77f18f9](https://github.com/ScriptedAlchemy/tracedecay/commit/77f18f935fde4f5458b40465c89354d848baf1b9))
* **logging:** install callsite keepalive inside capture ([#2591](https://github.com/ScriptedAlchemy/tracedecay/issues/2591)) ([5bfa2da](https://github.com/ScriptedAlchemy/tracedecay/commit/5bfa2da48744961139649a3fd2b721159925bb2a))
* **mcp:** fail daemon-initiated writes to a vanished peer ([#2579](https://github.com/ScriptedAlchemy/tracedecay/issues/2579)) ([72f5aaa](https://github.com/ScriptedAlchemy/tracedecay/commit/72f5aaa2c89e1ec61cccccb5d1216f006843c7cb)), closes [#2528](https://github.com/ScriptedAlchemy/tracedecay/issues/2528)
* **mcp:** serve user settings on projectless MCP sessions ([#2605](https://github.com/ScriptedAlchemy/tracedecay/issues/2605)) ([f5ca378](https://github.com/ScriptedAlchemy/tracedecay/commit/f5ca378a9a8e8612cb583b97cbb00aa0ba838f1a))
* **privacy:** keep redacted JSON documents valid JSON ([#2621](https://github.com/ScriptedAlchemy/tracedecay/issues/2621)) ([75926a1](https://github.com/ScriptedAlchemy/tracedecay/commit/75926a1b3a0e1f3f2619a8253364a53491323449)), closes [#2523](https://github.com/ScriptedAlchemy/tracedecay/issues/2523)
* **private-fs:** verify content when no stat witnesses a rewrite ([#2574](https://github.com/ScriptedAlchemy/tracedecay/issues/2574)) ([dab3d89](https://github.com/ScriptedAlchemy/tracedecay/commit/dab3d89f25dd92c0691dfe1014fedc5eda1dfc93))
* **query:** page index benches with the daemon's sealed bounds ([#2608](https://github.com/ScriptedAlchemy/tracedecay/issues/2608)) ([87b0de8](https://github.com/ScriptedAlchemy/tracedecay/commit/87b0de89c51da4514f6ea563d076bd33c6b2dd16)), closes [#2593](https://github.com/ScriptedAlchemy/tracedecay/issues/2593)
* **runtime-core:** grant discovery CLI fallback its reserve ([#2609](https://github.com/ScriptedAlchemy/tracedecay/issues/2609)) ([13a64b0](https://github.com/ScriptedAlchemy/tracedecay/commit/13a64b014c199ea504a03d15dccb0fb83b38d78a))
* **runtime:** gate swapped-page admission test to Linux ([#2584](https://github.com/ScriptedAlchemy/tracedecay/issues/2584)) ([4c8f039](https://github.com/ScriptedAlchemy/tracedecay/commit/4c8f03979de1ad5ae16ddfc4634cd21c82de2149)), closes [#2572](https://github.com/ScriptedAlchemy/tracedecay/issues/2572)
* **sessions:** scope Kimi warning census to its thread ([#2586](https://github.com/ScriptedAlchemy/tracedecay/issues/2586)) ([68108a3](https://github.com/ScriptedAlchemy/tracedecay/commit/68108a3e18ffb09438a2ca20e782672b35264a3d)), closes [#2571](https://github.com/ScriptedAlchemy/tracedecay/issues/2571)
* **sessions:** scope stale session-store refusals and reset ([#2613](https://github.com/ScriptedAlchemy/tracedecay/issues/2613)) ([8a16c0e](https://github.com/ScriptedAlchemy/tracedecay/commit/8a16c0e137295578ba7ddbdb1945a0c3581080e0))


### Performance Improvements

* **memory:** stop retaining scan caches, parse trees, catalogs ([#2592](https://github.com/ScriptedAlchemy/tracedecay/issues/2592)) ([0e4a5ab](https://github.com/ScriptedAlchemy/tracedecay/commit/0e4a5abfd4339ef14b8b011292b4fd6d6c446ce7))
* **sessions:** bound git convergence reads to new activity ([#2616](https://github.com/ScriptedAlchemy/tracedecay/issues/2616)) ([c067b81](https://github.com/ScriptedAlchemy/tracedecay/commit/c067b81172f63069c35cdc2c375ef0cd2571497e))

## [1.0.0-beta.61](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.60...v1.0.0-beta.61) (2026-09-29)


### ⚠ BREAKING CHANGES

* **code-index:** CodeIndexBuildPhaseV1 adds graph_publication, and estimated_remaining_seconds is null outside the batch phases. @tracedecay/sdk is 0.7.0.
* **query:** every continuation cursor is an opaque bound string and cursors from earlier builds are refused. Fact store `after`/`next_after` are opaque; `fact_store_list` takes `after` and returns `next_after` (was `after_fact_id`/`next_after_fact_id`); `configuration_audit` takes `cursor` and returns `next_cursor` (was `after_event_id`/`next_after_event_id`); `WorkAttemptListCursorV1` is opaque; the work-views continuation, the retrieve-evidence continuation `binding`, and `branch_list` `cursor`/`next_cursor` (was `after`/`next_after`) replace the old unbound shapes. `tracedecay work|workflow --json` exits non-zero on a typed problem.
* **kiro:** the host_cli_not_signed_in error code and the "not signed in" skip reason are gone; Kiro is configured whether or not kiro-cli is installed or signed in.
* **doctor:** `tracedecay doctor` prints finding families by label (`storage_runtime:`), exits 75 instead of 1 when no daemon listens, and gains `--json`.
* **retention:** collect unmounted scopes, size stores by kind ([#2531](https://github.com/ScriptedAlchemy/tracedecay/issues/2531))
* **sessions:** CaptureClaudeObservation* and capture_claude_observation are gone; callers use CaptureObservation* and capture_observation. ClaudeRecordSanitizerV1, SanitizedClaudeRecordV1, and ClaudeSanitizationOutcomeV1 are gone; the canonical names are RecordSanitizerV1, SanitizedObservationRecordV1, and ObservationSanitizationOutcomeV1.
* **hosts:** Context Scout startup reports Reset and does not replay receipts from a pre-provenance document. codex_additional_context_json is removed.
* **domain:** Claude observation ids and receipt ids are derived on tracedecay.observation.v1 and privacy.observation.v1. Historical Claude digests and the idempotency_key alias are refused. @tracedecay/sdk is 0.4.0.
* **workflow:** Workflow refusals change kind, code, owning_layer, and legal actions (see above); ApplicationProblemDetailV1 gains `stale_precondition`; the persisted Workflow effect problem shape changed and older records answer reset_required; handoff_issue refuses scopes that do not name an Active definition step and its admitted run. The TypeScript SDK moves to 0.4.0.
* **maintenance:** code-index scope retention receipts, transactions, and liveness proofs move to schema v2; a pending v1 scope transaction is refused as an incompatible schema instead of replayed.
* **hosts:** a host that is not installed or not signed in no longer makes install exit 1 or update-plugin/update/doctor exit 75; it is reported as skipped and exits 0.

### simplify

* **sessions:** drop claude observation aliases ([#2541](https://github.com/ScriptedAlchemy/tracedecay/issues/2541)) ([78bab96](https://github.com/ScriptedAlchemy/tracedecay/commit/78bab9644e20885772fc483ad77688f632c11632))


### Features

* **ci:** batch PR merge snapshots on warm Linux workers ([#2518](https://github.com/ScriptedAlchemy/tracedecay/issues/2518)) ([7205476](https://github.com/ScriptedAlchemy/tracedecay/commit/72054768b274056807a747914c2d29ae5fd03894))
* **ci:** hand trusted PR checks to the Hauler pool ([#2546](https://github.com/ScriptedAlchemy/tracedecay/issues/2546)) ([8176213](https://github.com/ScriptedAlchemy/tracedecay/commit/8176213587332e24170248ebb90b3ecaf98b0f6e))
* **ci:** pilot Hauler managed warm PR workers ([#2543](https://github.com/ScriptedAlchemy/tracedecay/issues/2543)) ([5375c9c](https://github.com/ScriptedAlchemy/tracedecay/commit/5375c9c938f6b00d1e35551c8afe844e1a483c26))


### Bug Fixes

* **ci:** guard PR cleanup and pin Clippy target ([#2488](https://github.com/ScriptedAlchemy/tracedecay/issues/2488)) ([fe6caf1](https://github.com/ScriptedAlchemy/tracedecay/commit/fe6caf1bed215cd601791a41bfc1193023220b08))
* **code-index:** attribute callback and module-scope calls ([#2504](https://github.com/ScriptedAlchemy/tracedecay/issues/2504)) ([0f0d12f](https://github.com/ScriptedAlchemy/tracedecay/commit/0f0d12fba568efde91f43ab33859b38445d34cc0))
* **code-index:** re-arm a seat refused by a store-lock holder ([#2507](https://github.com/ScriptedAlchemy/tracedecay/issues/2507)) ([abdbee4](https://github.com/ScriptedAlchemy/tracedecay/commit/abdbee4c6d8bdb87f564b317064580be8d49d40a))
* **code-index:** stop per-row memory sampling and graph replay ([#2566](https://github.com/ScriptedAlchemy/tracedecay/issues/2566)) ([6c1627c](https://github.com/ScriptedAlchemy/tracedecay/commit/6c1627c241a51161c64a194ae5a6668ab91c58b1))
* **code-index:** verify restarts and wait for the retained seat ([#2550](https://github.com/ScriptedAlchemy/tracedecay/issues/2550)) ([1321599](https://github.com/ScriptedAlchemy/tracedecay/commit/132159960f5818dd9414f90b1d31e0794f12127d))
* **daemon:** authority-record clients name a held managed daemon ([#2564](https://github.com/ScriptedAlchemy/tracedecay/issues/2564)) ([767ff3f](https://github.com/ScriptedAlchemy/tracedecay/commit/767ff3fb6800451fdb2d088a48329b7a40ad709e))
* **daemon:** project-routed clients name a held managed daemon ([#2524](https://github.com/ScriptedAlchemy/tracedecay/issues/2524)) ([28b77ac](https://github.com/ScriptedAlchemy/tracedecay/commit/28b77ac75b07d7bb937fdc49a94cac924a246d4a))
* **daemon:** stop a retired project's automation loop first ([#2516](https://github.com/ScriptedAlchemy/tracedecay/issues/2516)) ([8930aa4](https://github.com/ScriptedAlchemy/tracedecay/commit/8930aa40367e81e58ec93b0fef4a2433a9bc2d30))
* **doctor:** render the daemon's canonical findings in the CLI ([#2542](https://github.com/ScriptedAlchemy/tracedecay/issues/2542)) ([8a7c038](https://github.com/ScriptedAlchemy/tracedecay/commit/8a7c03801062320d8c54f192f9550e5b49b540ac))
* fit Windows paths, CRLF field sites, and change witnesses ([#2540](https://github.com/ScriptedAlchemy/tracedecay/issues/2540)) ([6d6fa98](https://github.com/ScriptedAlchemy/tracedecay/commit/6d6fa9828fb1bc41b2a295015644086142563acc))
* **hooks:** drain spools promptly and attribute every hook row ([#2480](https://github.com/ScriptedAlchemy/tracedecay/issues/2480)) ([aa0e324](https://github.com/ScriptedAlchemy/tracedecay/commit/aa0e3242dcc938978ae5c304533852e8ca66a373))
* **hosts:** report absent hosts as skipped ([#2497](https://github.com/ScriptedAlchemy/tracedecay/issues/2497)) ([a8d36b4](https://github.com/ScriptedAlchemy/tracedecay/commit/a8d36b479ca52a25db9017ab0a3c16afdd147a2d))
* **kiro:** edit Kiro's mcp.json directly, never run kiro-cli ([#2551](https://github.com/ScriptedAlchemy/tracedecay/issues/2551)) ([c2247fd](https://github.com/ScriptedAlchemy/tracedecay/commit/c2247fdbeb3b32bf5c8f35819130e40b02c577fa))
* **maintenance:** collect scopes of removed worktrees ([#2500](https://github.com/ScriptedAlchemy/tracedecay/issues/2500)) ([b9dbe4e](https://github.com/ScriptedAlchemy/tracedecay/commit/b9dbe4e2499daed0a1e0489696ce3dc521a8139f))
* **mcp:** unsafe_patterns reports unparseable files as gaps ([#2483](https://github.com/ScriptedAlchemy/tracedecay/issues/2483)) ([7e3a9a8](https://github.com/ScriptedAlchemy/tracedecay/commit/7e3a9a8e898c45ffb4774ed53e62e81dfb3e8a26)), closes [#2387](https://github.com/ScriptedAlchemy/tracedecay/issues/2387)
* **memory:** count swap and size worker slab to measured headroom ([#2527](https://github.com/ScriptedAlchemy/tracedecay/issues/2527)) ([161eccf](https://github.com/ScriptedAlchemy/tracedecay/commit/161eccf06b4c50097ed88ca77114ce79b333c0cc))
* **observation:** reset stores predating unified identity ([#2555](https://github.com/ScriptedAlchemy/tracedecay/issues/2555)) ([9f0f92f](https://github.com/ScriptedAlchemy/tracedecay/commit/9f0f92f5af477e6011911c32604d6996ce6a4281))
* **query:** bind every continuation cursor to its request ([#2496](https://github.com/ScriptedAlchemy/tracedecay/issues/2496)) ([1c85d67](https://github.com/ScriptedAlchemy/tracedecay/commit/1c85d6777d944537d826ec60a7fd3a5d25297f35)), closes [#2352](https://github.com/ScriptedAlchemy/tracedecay/issues/2352) [#2372](https://github.com/ScriptedAlchemy/tracedecay/issues/2372)
* resume interrupted HTTP socket waits ([#2511](https://github.com/ScriptedAlchemy/tracedecay/issues/2511)) ([9ac71a3](https://github.com/ScriptedAlchemy/tracedecay/commit/9ac71a3a0c69e0104b943e423437922e379da209))
* **retention:** collect unmounted scopes, size stores by kind ([#2531](https://github.com/ScriptedAlchemy/tracedecay/issues/2531)) ([5396f34](https://github.com/ScriptedAlchemy/tracedecay/commit/5396f349c44cf4e3bb1b3d42bcec1d66d2922e15))
* **sessions:** report session lookup store failures ([#2570](https://github.com/ScriptedAlchemy/tracedecay/issues/2570)) ([217c972](https://github.com/ScriptedAlchemy/tracedecay/commit/217c9724c88250b6d1411f67fde4d4c31116ed93))
* **sessions:** show projection state, drop fake Cursor tool ids ([#2508](https://github.com/ScriptedAlchemy/tracedecay/issues/2508)) ([1321159](https://github.com/ScriptedAlchemy/tracedecay/commit/13211590f4c948b5cc12f34b809b29cc447287d9))
* **source-edit:** honor sanitized rename bytes and file headers ([#2492](https://github.com/ScriptedAlchemy/tracedecay/issues/2492)) ([fd5825e](https://github.com/ScriptedAlchemy/tracedecay/commit/fd5825eaf3a32e3ff9eea50a8ef398b2da917b88))
* superseded fact reads, help examples, adjudication evidence ([#2506](https://github.com/ScriptedAlchemy/tracedecay/issues/2506)) ([ff19050](https://github.com/ScriptedAlchemy/tracedecay/commit/ff1905033de0ef2e5e36d049bf22c6643a7f9d7a))
* **workflow:** answer Workflow refusals with typed states ([#2486](https://github.com/ScriptedAlchemy/tracedecay/issues/2486)) ([6aac87f](https://github.com/ScriptedAlchemy/tracedecay/commit/6aac87f8aa73c3d798e835d7928a85fa94369288)), closes [#2379](https://github.com/ScriptedAlchemy/tracedecay/issues/2379) [#2380](https://github.com/ScriptedAlchemy/tracedecay/issues/2380)


### Performance Improvements

* **ci:** reuse completed warm PR verdicts in queued Linux jobs ([#2529](https://github.com/ScriptedAlchemy/tracedecay/issues/2529)) ([2eb3367](https://github.com/ScriptedAlchemy/tracedecay/commit/2eb33677d3bc00cccf7e662928b6ca11f11791af))
* **hooks:** group-commit hook admission with its owed work ([#2544](https://github.com/ScriptedAlchemy/tracedecay/issues/2544)) ([c063a0d](https://github.com/ScriptedAlchemy/tracedecay/commit/c063a0d7fc51fb76f7c37007775a14477379f6c8))
* **observability:** batch owner fact settlement and spool acks ([#2501](https://github.com/ScriptedAlchemy/tracedecay/issues/2501)) ([4c2b061](https://github.com/ScriptedAlchemy/tracedecay/commit/4c2b061db1593ae3f1b310632d25e7cb750125ba))
* **search:** cache prefaces and skip impossible fuzzy terms ([#2459](https://github.com/ScriptedAlchemy/tracedecay/issues/2459)) ([6bf9406](https://github.com/ScriptedAlchemy/tracedecay/commit/6bf94062e23658051daf414f9f7b42a3e0456d44))


### Code Refactoring

* **domain:** drop legacy observation identity ([#2532](https://github.com/ScriptedAlchemy/tracedecay/issues/2532)) ([907b435](https://github.com/ScriptedAlchemy/tracedecay/commit/907b435cafd6734b8b132c214f7231463dd0656d))
* **hosts:** reset scout provenance, drop aliases ([#2538](https://github.com/ScriptedAlchemy/tracedecay/issues/2538)) ([1abffbb](https://github.com/ScriptedAlchemy/tracedecay/commit/1abffbbe424960705097cd7b0c57ee0d5ed3fca0))

## [1.0.0-beta.60](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.59...v1.0.0-beta.60) (2026-09-28)


### ⚠ BREAKING CHANGES

* **update:** install.sh requires a signed-in GitHub CLI to verify the archive's build provenance, or TRACEDECAY_INSTALL_UNATTESTED=1 to install on the same-release checksum alone.
* **memory:** ProcessResidentSampleV1 gains cgroup_committed_bytes and admission publishes max(unreclaimable bytes, cgroup committed bytes); indexing and graph publication checkpoints refuse over the watermark with a transient ResidentMemoryRefused.
* **sessions:** host-coverage rows record an unavailable refusal as its own file_id code (4-7). The unreleased packed file_id encoding from #2412 is no longer decoded; such rows drop out of status until the next sweep rewrites them.
* **search:** lexical artifacts move to format revision 30. Older artifacts are incompatible and rebuild from the sealed generation.
* **dashboard:** dashboard HTTP requests need the listener's access token. Open the launch URL `tracedecay dashboard` prints, or send the token as the Basic password for user `tracedecay`.
* **code-index:** code-index search, similar, and redundancy reads on one project no longer queue behind a single execution permit or return search_capacity_unavailable while another read is in progress.
* **sessions:** OpenCode observation source generation is a bounded database-header fingerprint instead of a whole-file snapshot digest. Previously admitted OpenCode observations are rewritten under that generation on the next ingest.
* **hooks:** the hint_outcomes unavailable reason for a missing analytics store is now `analytics_authority_unavailable` (was `accounting_authority_unavailable`).
* **cli:** `tracedecay init|sync --skip-folder/--include-folder` and `tracedecay sync --doctor` are removed; run `tracedecay doctor` directly.
* `ProjectStatusV1.git_staleness` is now the tagged union `{status: current, watermark}` | `{status: stale, watermark, head}` | `{status: unavailable, reason}` instead of `{status, reason, message}`; @tracedecay/sdk 0.3.0 carries the new type. Graph primitives answer an unavailable graph with an `application.code-graph.*` problem instead of an evidence packet terminated `unavailable`.

### Features

* **ci:** trial warm workers across trusted PR heads ([#2450](https://github.com/ScriptedAlchemy/tracedecay/issues/2450)) ([e329903](https://github.com/ScriptedAlchemy/tracedecay/commit/e329903946a29b70eb1340a7347e6afcfefb3f15))
* **code-index:** bind Python, Go, Java, Ruby cross-file calls ([#2485](https://github.com/ScriptedAlchemy/tracedecay/issues/2485)) ([3546048](https://github.com/ScriptedAlchemy/tracedecay/commit/354604822865494d96ef86bf54d8d7970696caac))
* **kimi:** refresh installed plugin through kimi web ([#2431](https://github.com/ScriptedAlchemy/tracedecay/issues/2431)) ([da2913e](https://github.com/ScriptedAlchemy/tracedecay/commit/da2913e3c158a35e8921ad7c80c56a416eb78af9))
* **loom:** serve recorded tool and PR events; drop Work priority ([#2371](https://github.com/ScriptedAlchemy/tracedecay/issues/2371)) ([f325204](https://github.com/ScriptedAlchemy/tracedecay/commit/f325204ac477fd4c73cd3eaa4d918c5a28db1064))


### Bug Fixes

* bound shutdown during project open; fix three test races ([#2471](https://github.com/ScriptedAlchemy/tracedecay/issues/2471)) ([9306ec3](https://github.com/ScriptedAlchemy/tracedecay/commit/9306ec3aa9390f64d436f8fd4b36790f9200ff5a)), closes [#2391](https://github.com/ScriptedAlchemy/tracedecay/issues/2391) [#2393](https://github.com/ScriptedAlchemy/tracedecay/issues/2393) [#2425](https://github.com/ScriptedAlchemy/tracedecay/issues/2425) [#2430](https://github.com/ScriptedAlchemy/tracedecay/issues/2430)
* **ci:** cancel closed PR checks through native concurrency ([#2445](https://github.com/ScriptedAlchemy/tracedecay/issues/2445)) ([e4bfc90](https://github.com/ScriptedAlchemy/tracedecay/commit/e4bfc90eb73af08ea690f873dfcc7ca467acc505))
* **ci:** restore queued pull request checks ([#2444](https://github.com/ScriptedAlchemy/tracedecay/issues/2444)) ([11f3e75](https://github.com/ScriptedAlchemy/tracedecay/commit/11f3e7519920cbf1b4a4e742e21276615adbb41e))
* **claude:** take back the plugin allow rule on uninstall ([#2433](https://github.com/ScriptedAlchemy/tracedecay/issues/2433)) ([173ea74](https://github.com/ScriptedAlchemy/tracedecay/commit/173ea745829116c9861f69372d846ef0eeb09834))
* **claude:** take back the plugin allow rule on uninstall ([#2438](https://github.com/ScriptedAlchemy/tracedecay/issues/2438)) ([fd9cdd1](https://github.com/ScriptedAlchemy/tracedecay/commit/fd9cdd131d89b26461d6f408e2f9bd4fb99f1bbf))
* clear workspace clippy and confine test host-CLI lookup ([#2457](https://github.com/ScriptedAlchemy/tracedecay/issues/2457)) ([41ca5be](https://github.com/ScriptedAlchemy/tracedecay/commit/41ca5becf8505390b2de1c805e19c1e76b3ebbb0))
* **cli:** refuse unmounted sync/init flags at parse time ([#2383](https://github.com/ScriptedAlchemy/tracedecay/issues/2383)) ([7583e8b](https://github.com/ScriptedAlchemy/tracedecay/commit/7583e8beb94e3552d834a22cfdef1cc6f6ce8ab7))
* **cli:** route tool project selectors and git-sync dry run ([#2382](https://github.com/ScriptedAlchemy/tracedecay/issues/2382)) ([4558169](https://github.com/ScriptedAlchemy/tracedecay/commit/4558169a87ee00bca2eb6ecd1d6a1749f3cf19aa)), closes [#2236](https://github.com/ScriptedAlchemy/tracedecay/issues/2236) [#2353](https://github.com/ScriptedAlchemy/tracedecay/issues/2353)
* **code-index-runtime:** retry generation reads a store writer blocks ([#2405](https://github.com/ScriptedAlchemy/tracedecay/issues/2405)) ([2655141](https://github.com/ScriptedAlchemy/tracedecay/commit/2655141197a18e97fa4b527b7c0b1359224b56f7))
* **code-index:** bound dependency admission's wait for the seat ([#2478](https://github.com/ScriptedAlchemy/tracedecay/issues/2478)) ([228a614](https://github.com/ScriptedAlchemy/tracedecay/commit/228a614cbe6a8b5e4eb68873865d354813e9157f))
* **code-index:** isolate graph build memory charges ([046a906](https://github.com/ScriptedAlchemy/tracedecay/commit/046a90698e7d719692e75e3a8fd3da8750633023)), closes [#2363](https://github.com/ScriptedAlchemy/tracedecay/issues/2363)
* **code-index:** keep text projection growth off graph build charges ([d74bbf2](https://github.com/ScriptedAlchemy/tracedecay/commit/d74bbf20496948cc9059803563755a1c890de3cc))
* **code-index:** report direct recursion in callers and callees ([#2436](https://github.com/ScriptedAlchemy/tracedecay/issues/2436)) ([b21de89](https://github.com/ScriptedAlchemy/tracedecay/commit/b21de89ad5bfc0dbc8f75127a9318a11946f406c))
* **code-index:** resume lexical text from the parent artifact ([#2437](https://github.com/ScriptedAlchemy/tracedecay/issues/2437)) ([9339173](https://github.com/ScriptedAlchemy/tracedecay/commit/9339173d71ed45b5b54b16e8f5cbb9584df318d6)), closes [#1226](https://github.com/ScriptedAlchemy/tracedecay/issues/1226)
* **code-index:** run concurrent project searches ([9354411](https://github.com/ScriptedAlchemy/tracedecay/commit/93544113eec678e7af94a6492e154e4311da6654)), closes [#2397](https://github.com/ScriptedAlchemy/tracedecay/issues/2397)
* **code-index:** skip Git paths no logical path can carry ([#2429](https://github.com/ScriptedAlchemy/tracedecay/issues/2429)) ([171aede](https://github.com/ScriptedAlchemy/tracedecay/commit/171aedea79feecc6a83fc52dc285c5f3f2f079d2))
* **daemon:** answer session admin calls as mounting on the core owner ([#2432](https://github.com/ScriptedAlchemy/tracedecay/issues/2432)) ([af6d0c9](https://github.com/ScriptedAlchemy/tracedecay/commit/af6d0c91438b864e8097af0a2774ab6a2cecd40f)), closes [#2399](https://github.com/ScriptedAlchemy/tracedecay/issues/2399)
* **daemon:** keep the core-publish hold out of production ([3661dea](https://github.com/ScriptedAlchemy/tracedecay/commit/3661deacad9ce31d5b3176b8b883f3ba26464a1b))
* **daemon:** keep the core-publish hold out of production ([3a5f129](https://github.com/ScriptedAlchemy/tracedecay/commit/3a5f1290d2a0216510e5e2768a15eca387909a1d))
* **daemon:** stop telling callers no managed service is installed ([#2406](https://github.com/ScriptedAlchemy/tracedecay/issues/2406)) ([2cbc87c](https://github.com/ScriptedAlchemy/tracedecay/commit/2cbc87c8ba314d6916ef0c3f6e77dc15f5c3dbf2))
* **dashboard:** check generated contract aliases ([#2449](https://github.com/ScriptedAlchemy/tracedecay/issues/2449)) ([691acc3](https://github.com/ScriptedAlchemy/tracedecay/commit/691acc36c22b87148ddaa70e8633e6701df40aef)), closes [#2411](https://github.com/ScriptedAlchemy/tracedecay/issues/2411)
* **dashboard:** require a per-listener access token ([#2435](https://github.com/ScriptedAlchemy/tracedecay/issues/2435)) ([11a229b](https://github.com/ScriptedAlchemy/tracedecay/commit/11a229b655746f06f95d686100036340b114e2ff))
* **dashboard:** validate structural decoder contracts ([5f44db9](https://github.com/ScriptedAlchemy/tracedecay/commit/5f44db9723799d280e0195449f2db8a4542f19d3))
* **hooks:** bound native host payloads by the host wire limit ([#2421](https://github.com/ScriptedAlchemy/tracedecay/issues/2421)) ([0d58872](https://github.com/ScriptedAlchemy/tracedecay/commit/0d58872c34df25b128e902baf406afd5ea12d4f7))
* **hooks:** keep the worktree epoch across binding republication ([#2394](https://github.com/ScriptedAlchemy/tracedecay/issues/2394)) ([9abddf1](https://github.com/ScriptedAlchemy/tracedecay/commit/9abddf193f917053a68f46b7660025e30b816662))
* **hooks:** settle hook hint outcomes on project transcript ingest ([#2395](https://github.com/ScriptedAlchemy/tracedecay/issues/2395)) ([a745b4d](https://github.com/ScriptedAlchemy/tracedecay/commit/a745b4debaab3afcb0ae69f53eccb8910e74c979)), closes [#2355](https://github.com/ScriptedAlchemy/tracedecay/issues/2355)
* **hosts:** uninstall restores exactly what install changed ([#2477](https://github.com/ScriptedAlchemy/tracedecay/issues/2477)) ([69579c4](https://github.com/ScriptedAlchemy/tracedecay/commit/69579c4a1d32c50e3cf94920fad6fd6de8b79cee))
* **install:** replace the installed binary atomically ([#2378](https://github.com/ScriptedAlchemy/tracedecay/issues/2378)) ([1fa912f](https://github.com/ScriptedAlchemy/tracedecay/commit/1fa912f1c6a0aa9447f65db573ed2abd179525b2))
* **mcp:** detect same-second edits in commit_context ([#2388](https://github.com/ScriptedAlchemy/tracedecay/issues/2388)) ([5c9e3b4](https://github.com/ScriptedAlchemy/tracedecay/commit/5c9e3b437bef9e53b35e072eae320f2e9062876b)), closes [#2245](https://github.com/ScriptedAlchemy/tracedecay/issues/2245)
* **memory:** admit graph builds against live cgroup RSS ([#2442](https://github.com/ScriptedAlchemy/tracedecay/issues/2442)) ([ccd4c0e](https://github.com/ScriptedAlchemy/tracedecay/commit/ccd4c0e97072932ab3f8626d6da675ec2b6a218f)), closes [#2398](https://github.com/ScriptedAlchemy/tracedecay/issues/2398)
* **memory:** bound growth by measured resident headroom ([12f6b82](https://github.com/ScriptedAlchemy/tracedecay/commit/12f6b825f5497704af3cdc92b87f60b02fa1a27b))
* **memory:** trim glibc arenas that the mimalloc release skipped ([#2491](https://github.com/ScriptedAlchemy/tracedecay/issues/2491)) ([cc5a895](https://github.com/ScriptedAlchemy/tracedecay/commit/cc5a895c62983a2ddeca0db7aa026e891adee059))
* **observability:** preserve independent owner facts in batches ([f543113](https://github.com/ScriptedAlchemy/tracedecay/commit/f54311364ee6b31c3592e7cddaa5c26e3792ede4))
* **release:** commit lockfile refresh without rewriting git config ([#2370](https://github.com/ScriptedAlchemy/tracedecay/issues/2370)) ([d9b9759](https://github.com/ScriptedAlchemy/tracedecay/commit/d9b97599a46c3723d753f6d63a79925c9e656797)), closes [#2367](https://github.com/ScriptedAlchemy/tracedecay/issues/2367)
* report graph, config, watermark, doctor states truthfully ([#2368](https://github.com/ScriptedAlchemy/tracedecay/issues/2368)) ([061cd62](https://github.com/ScriptedAlchemy/tracedecay/commit/061cd6267dcc03a1e2d9493b3dd459d92d8341df))
* **search-eval:** measure the chunks production emits, not a pin ([#2404](https://github.com/ScriptedAlchemy/tracedecay/issues/2404)) ([1fe4415](https://github.com/ScriptedAlchemy/tracedecay/commit/1fe441558fd8eb3730fe4926418f27e26a84c27b)), closes [#2275](https://github.com/ScriptedAlchemy/tracedecay/issues/2275)
* **search:** bound concurrent readers by resident memory ([52039c0](https://github.com/ScriptedAlchemy/tracedecay/commit/52039c0548317026021676e3fec47b619a3c36eb))
* **sessions:** admit Codex catch-up before full rediscovery ([3be9833](https://github.com/ScriptedAlchemy/tracedecay/commit/3be983375762529191b043a9a13d29171246520e))
* **sessions:** admit Codex catch-up on a 9k rollout profile ([233742f](https://github.com/ScriptedAlchemy/tracedecay/commit/233742f0d7688f8ed46d0f3fcbddcff709600467))
* **sessions:** detect transcript edits inside coarse timestamps ([5dafabe](https://github.com/ScriptedAlchemy/tracedecay/commit/5dafabe6a786fa567fad179135d227ee6064f82b))
* **sessions:** detect transcript edits inside coarse timestamps ([53a5d37](https://github.com/ScriptedAlchemy/tracedecay/commit/53a5d37b41592a14a8e14f79bb15868b1dd49a12))
* **sessions:** read OpenCode history without a whole-file snapshot ([ff2d8d1](https://github.com/ScriptedAlchemy/tracedecay/commit/ff2d8d166ce7f57f733722705af87770e0d29f7c))
* **sessions:** restore bounded Codex discovery batches ([86329cb](https://github.com/ScriptedAlchemy/tracedecay/commit/86329cb915ef336811f884312d275ec60ac29c29))
* **sessions:** retain coherent OpenCode page snapshots ([55a127f](https://github.com/ScriptedAlchemy/tracedecay/commit/55a127ff942e654817de6e8962c45dfd80585800))
* **sessions:** store host coverage reasons explicitly ([#2453](https://github.com/ScriptedAlchemy/tracedecay/issues/2453)) ([284d352](https://github.com/ScriptedAlchemy/tracedecay/commit/284d35230e1427059812e7627cf116c1bf00085d))
* **update:** verify release build-provenance attestations ([#2473](https://github.com/ScriptedAlchemy/tracedecay/issues/2473)) ([3989d9a](https://github.com/ScriptedAlchemy/tracedecay/commit/3989d9a0640bc38c5e6d0578d1085335dd61231e))


### Performance Improvements

* **ci:** share compatible Linux test workers ([#2443](https://github.com/ScriptedAlchemy/tracedecay/issues/2443)) ([c8e06a9](https://github.com/ScriptedAlchemy/tracedecay/commit/c8e06a9f9b1ba6ae7cd0af3b9086915710893485))
* **cli:** skip schema bodies on tool dispatch ([2150c91](https://github.com/ScriptedAlchemy/tracedecay/commit/2150c91ed843eaca30b6d9297bc05a2816c177d2))
* **cli:** skip schema bodies on tool dispatch ([156d2d1](https://github.com/ScriptedAlchemy/tracedecay/commit/156d2d1a65fb8c657bb1cc0f1eec0529c8417940))
* **dashboard:** cut cold tsc by not inferring generated zod contracts ([228d3df](https://github.com/ScriptedAlchemy/tracedecay/commit/228d3df31913ba77a2a3b59141ec6bf786df2825))
* **dashboard:** emit structural contract types ([d301aa8](https://github.com/ScriptedAlchemy/tracedecay/commit/d301aa89c00901e7766b271bf67b25c51e2d854d))
* **observability:** batch owner facts without dropping siblings ([daef4c8](https://github.com/ScriptedAlchemy/tracedecay/commit/daef4c88c5ec7073737f9dd135b2e7eec6ee00f8))
* **observability:** drain owner facts in one transaction ([9a9db6d](https://github.com/ScriptedAlchemy/tracedecay/commit/9a9db6d03151e024b583be84812aa10d3fc00598))
* **search:** merge bounded preface scoring from [#2439](https://github.com/ScriptedAlchemy/tracedecay/issues/2439) ([17158a9](https://github.com/ScriptedAlchemy/tracedecay/commit/17158a90ec27b8bd9a0f8c3e58b6d8ecb06df63b))
* **search:** score lexical candidates from a row-block preface ([73ed289](https://github.com/ScriptedAlchemy/tracedecay/commit/73ed289eab1c51de5e77365a24f4f3f5b853cd8f))

## [1.0.0-beta.59](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.58...v1.0.0-beta.59) (2026-09-28)


### ⚠ BREAKING CHANGES

* **mcp:** every `tracedecay tool` route now connects to the daemon socket named by TRACEDECAY_DAEMON_SOCKET when it is set, instead of the daemon the client profile's authority record names. A missing socket is the typed daemon-unreachable refusal with exit code 69 for every tool (previously typed tools such as `status` still answered). The MCP generic compatibility fallback is gone: a tool name no typed owner serves is `unknown tool`.
* **query:** callable-code pagination cursors (`code_callees` and the other callable-code reads) now bind a fingerprint of every parameter they were minted for. Such cursors minted by earlier builds, and one replayed with a changed parameter, are refused as a typed invalid_request naming the parameter, and `tracedecay tool` exits non-zero instead of exiting 0 with an empty failed result. Restart pagination without a cursor.
* **automation:** fact_store_curate returns FactStoreCurateResultV1 {run_id, task, request_digest, state: "started"} instead of the AutomationRunResultV1 terminal. Read the run's terminal with automation_run_view. @tracedecay/sdk 0.2.0 validates the new receipt; 0.1.0 clients reject it.

### simplify

* **mcp:** delete the tool compatibility dispatch layer ([#2366](https://github.com/ScriptedAlchemy/tracedecay/issues/2366)) ([8b3bcf8](https://github.com/ScriptedAlchemy/tracedecay/commit/8b3bcf85d7403385b7d26929ceeafad48daf7576))


### Features

* **automation:** answer fact_store_curate with its run receipt ([#2350](https://github.com/ScriptedAlchemy/tracedecay/issues/2350)) ([a5e0119](https://github.com/ScriptedAlchemy/tracedecay/commit/a5e011915f5569f970a0ed7ef898852117f438c2)), closes [#2299](https://github.com/ScriptedAlchemy/tracedecay/issues/2299) [#2334](https://github.com/ScriptedAlchemy/tracedecay/issues/2334)


### Bug Fixes

* **code-index:** answer master-red reads from their true authority ([#2361](https://github.com/ScriptedAlchemy/tracedecay/issues/2361)) ([4ada4eb](https://github.com/ScriptedAlchemy/tracedecay/commit/4ada4eb89c6c7e2d1c5ff119d63f179cb0574b99))
* **code-index:** charge the sealed graph build its structural peak ([#2348](https://github.com/ScriptedAlchemy/tracedecay/issues/2348)) ([6ae6461](https://github.com/ScriptedAlchemy/tracedecay/commit/6ae646121247deb56e4448037a028abebdd45ba8)), closes [#2123](https://github.com/ScriptedAlchemy/tracedecay/issues/2123)
* **code-index:** end fresh and ready waits after the graph tail ([#2365](https://github.com/ScriptedAlchemy/tracedecay/issues/2365)) ([fd10010](https://github.com/ScriptedAlchemy/tracedecay/commit/fd1001095a87eb8b39ddeef8866d4fdbde799d0a))
* **context:** anchor identifiers the task names and lead with them ([#2359](https://github.com/ScriptedAlchemy/tracedecay/issues/2359)) ([ea3b0cb](https://github.com/ScriptedAlchemy/tracedecay/commit/ea3b0cbbf8252d1fc125d0fea97ad2435bb8311c))
* **daemon:** carry projectless refusals as structured content ([#2345](https://github.com/ScriptedAlchemy/tracedecay/issues/2345)) ([acceceb](https://github.com/ScriptedAlchemy/tracedecay/commit/accecebc5c21f00957ae811d8c4e114cb958ff3c))
* **daemon:** report a busy configuration store as unavailable ([#2357](https://github.com/ScriptedAlchemy/tracedecay/issues/2357)) ([597403f](https://github.com/ScriptedAlchemy/tracedecay/commit/597403fdb2d97a47353d8b89dc7a90f0c660a1f1))
* **query:** refuse a cursor presented with changed parameters ([#2358](https://github.com/ScriptedAlchemy/tracedecay/issues/2358)) ([acec192](https://github.com/ScriptedAlchemy/tracedecay/commit/acec192f7639b64ccec222e7df2020af5124a11e))
* **release:** neutralize closing keywords on manual PR refresh ([#2349](https://github.com/ScriptedAlchemy/tracedecay/issues/2349)) ([4472590](https://github.com/ScriptedAlchemy/tracedecay/commit/447259007f8742a6b824fc8f22407606569a5876))

## [1.0.0-beta.58](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.57...v1.0.0-beta.58) (2026-09-27)


### Bug Fixes

* **code-index:** serve the first index without the whole decode ([#2332](https://github.com/ScriptedAlchemy/tracedecay/issues/2332)) ([60eec1f](https://github.com/ScriptedAlchemy/tracedecay/commit/60eec1f255dcd5aa54ad1ff4bbe442b37175a5e8))
* **code-index:** sweep source after a publication's text projection ([#2331](https://github.com/ScriptedAlchemy/tracedecay/issues/2331)) ([85affed](https://github.com/ScriptedAlchemy/tracedecay/commit/85affeda8edd8be0f9768f953373669ad3372c9a)), closes [#2322](https://github.com/ScriptedAlchemy/tracedecay/issues/2322)
* **code-index:** verify fresh waits cheaply and type delivered saves ([#2341](https://github.com/ScriptedAlchemy/tracedecay/issues/2341)) ([f3f7e04](https://github.com/ScriptedAlchemy/tracedecay/commit/f3f7e04ea0213e0d8bae9b13167bec238f7f2f6c))
* **doctor:** exit 75 for pending operator steps update-plugin reports ([#2326](https://github.com/ScriptedAlchemy/tracedecay/issues/2326)) ([b91ce30](https://github.com/ScriptedAlchemy/tracedecay/commit/b91ce30b5efb0198fd1f93b339bb115bb19ce17a))
* **mcp-catalog:** keep an unsized project count out of context help ([#2323](https://github.com/ScriptedAlchemy/tracedecay/issues/2323)) ([5f2dfe3](https://github.com/ScriptedAlchemy/tracedecay/commit/5f2dfe30516620ee000f91ea6dbd5b4273cc8559))
* **mcp:** render parked refusals and graph-tool errors as typed fields ([#2340](https://github.com/ScriptedAlchemy/tracedecay/issues/2340)) ([d0d4d3a](https://github.com/ScriptedAlchemy/tracedecay/commit/d0d4d3a43ab94a3a137e7d65bb7ae5423b3e7f02))
* **receipts:** report measured elapsed time on read receipts ([#2339](https://github.com/ScriptedAlchemy/tracedecay/issues/2339)) ([db1a928](https://github.com/ScriptedAlchemy/tracedecay/commit/db1a9281d14e7d7450e24c87209807339f63780b))
* **release:** neutralize markdown-linked closing references ([#2328](https://github.com/ScriptedAlchemy/tracedecay/issues/2328)) ([41fb9be](https://github.com/ScriptedAlchemy/tracedecay/commit/41fb9beba9ae95bbf3123fbdf0b82ba1feea36a6))
* **update:** classify GitHub release lookup failures ([#2337](https://github.com/ScriptedAlchemy/tracedecay/issues/2337)) ([4c4c54e](https://github.com/ScriptedAlchemy/tracedecay/commit/4c4c54e5795fb95e3dd6dee4186b16a75b202a3c))


### Performance Improvements

* **code-index:** cut fixed costs from the one-file index path ([#2338](https://github.com/ScriptedAlchemy/tracedecay/issues/2338)) ([761adc2](https://github.com/ScriptedAlchemy/tracedecay/commit/761adc259724ded81821ac75836518c9463dd00b)), closes [#2281](https://github.com/ScriptedAlchemy/tracedecay/issues/2281)
* **diagnostics:** check only changed TypeScript projects at the seal ([#2325](https://github.com/ScriptedAlchemy/tracedecay/issues/2325)) ([f58a9f1](https://github.com/ScriptedAlchemy/tracedecay/commit/f58a9f1146671511bc5e7f402e772b37404ec2e3))
* **hooks:** group-commit hook spool appends ([#2327](https://github.com/ScriptedAlchemy/tracedecay/issues/2327)) ([d868893](https://github.com/ScriptedAlchemy/tracedecay/commit/d868893f3418ecd9b91235a51ca56ee59d869cd2)), closes [#2264](https://github.com/ScriptedAlchemy/tracedecay/issues/2264)

## [1.0.0-beta.57](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.56...v1.0.0-beta.57) (2026-09-27)


### Bug Fixes

* **automation:** retire unreferenced refused effect journals ([#2316](https://github.com/ScriptedAlchemy/tracedecay/issues/2316)) ([f0b18b4](https://github.com/ScriptedAlchemy/tracedecay/commit/f0b18b4525b65760999adebf624415fba4d393f4))
* **cli:** keep the installed version when codesign fails ([87d275d](https://github.com/ScriptedAlchemy/tracedecay/commit/87d275d2481093da94cc8fea71d9a2305b4a7891)), closes [#2231](https://github.com/ScriptedAlchemy/tracedecay/issues/2231)
* **cli:** type readiness waits and projectless refusals end to end ([#2314](https://github.com/ScriptedAlchemy/tracedecay/issues/2314)) ([95a63d4](https://github.com/ScriptedAlchemy/tracedecay/commit/95a63d4c6c119c1c8db91549d62d97c56d72cd24))
* **code-index:** wait for a lapsed source proof before refusing reads ([#2318](https://github.com/ScriptedAlchemy/tracedecay/issues/2318)) ([b80c426](https://github.com/ScriptedAlchemy/tracedecay/commit/b80c426c03f5a76673aa65ab5b75276fe863cffa))
* **config:** key pinned configuration by owning profile ([#2304](https://github.com/ScriptedAlchemy/tracedecay/issues/2304)) ([0477c09](https://github.com/ScriptedAlchemy/tracedecay/commit/0477c097eceb8ea80fb0f5ac1d5dd9c87392616e))
* **domain:** box project route detail so master clippy passes ([#2315](https://github.com/ScriptedAlchemy/tracedecay/issues/2315)) ([1a0287b](https://github.com/ScriptedAlchemy/tracedecay/commit/1a0287bcfd19b58fc98c706f99f73661297b5e7b)), closes [#2308](https://github.com/ScriptedAlchemy/tracedecay/issues/2308)
* **hosts:** remove install-created directories on uninstall ([#2309](https://github.com/ScriptedAlchemy/tracedecay/issues/2309)) ([453cd45](https://github.com/ScriptedAlchemy/tracedecay/commit/453cd459fbe27f735b725ce34aa51d5de1fac154))
* **release:** stop release PRs closing referenced issues ([5ad8106](https://github.com/ScriptedAlchemy/tracedecay/commit/5ad810677f3d5e0126a7160465783e1924b6adc5))

## [1.0.0-beta.56](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.55...v1.0.0-beta.56) (2026-09-27)


### Features

* **contracts:** carry problem detail through edit, graph, diagnostics ([#2289](https://github.com/ScriptedAlchemy/tracedecay/issues/2289)) ([0bbebcb](https://github.com/ScriptedAlchemy/tracedecay/commit/0bbebcbd7bb9dce9136af50ad8380a8152d1cb72))
* **index:** bound durable artifact restore ([d054014](https://github.com/ScriptedAlchemy/tracedecay/commit/d0540149fe89e6dafeff2b94a8ed7740ff4707d0))
* **mcp:** rank context related symbols before the cut ([#2292](https://github.com/ScriptedAlchemy/tracedecay/issues/2292)) ([cdc1a2a](https://github.com/ScriptedAlchemy/tracedecay/commit/cdc1a2a64dd46f62954d20ad278d8882b1b9d3dd))
* **runtime:** bound durable restore and memory ownership ([969c65f](https://github.com/ScriptedAlchemy/tracedecay/commit/969c65fb66af81fdffe8723256a427387489a395))


### Bug Fixes

* **code-index:** bind scoped glob and inline-mod use calls ([#2294](https://github.com/ScriptedAlchemy/tracedecay/issues/2294)) ([02d91e5](https://github.com/ScriptedAlchemy/tracedecay/commit/02d91e533a1370cbec5add138a18e6d3caaabf69))
* **daemon-control:** compile Windows callers; gate the Windows target ([#2290](https://github.com/ScriptedAlchemy/tracedecay/issues/2290)) ([d9ef7b1](https://github.com/ScriptedAlchemy/tracedecay/commit/d9ef7b1f3067d32276acb3851a45cb8c3ce5a21c)), closes [#2286](https://github.com/ScriptedAlchemy/tracedecay/issues/2286)
* **mcp_suite:** seed stores without config.json ([0adc022](https://github.com/ScriptedAlchemy/tracedecay/commit/0adc022075dab60cfc73fcb69ebae270244e8103)), closes [#2215](https://github.com/ScriptedAlchemy/tracedecay/issues/2215)
* **mcp:** bound plan context reads and derive lane freshness once ([#2297](https://github.com/ScriptedAlchemy/tracedecay/issues/2297)) ([e891e6c](https://github.com/ScriptedAlchemy/tracedecay/commit/e891e6c41588eb3b0740971ca13ad21d0f967be0))
* **mcp:** preserve parked route details ([21552e3](https://github.com/ScriptedAlchemy/tracedecay/commit/21552e37643f52f4fc993642f14db4c819416e8a))


### Performance Improvements

* **code-index:** decode sealed graph inputs once ([0d1f06f](https://github.com/ScriptedAlchemy/tracedecay/commit/0d1f06f02cca52b24fc764f42d4977d7f5344abb))
* **code-index:** share one decode across linked worktrees ([#2301](https://github.com/ScriptedAlchemy/tracedecay/issues/2301)) ([3428779](https://github.com/ScriptedAlchemy/tracedecay/commit/3428779820ac323aacb2f88dca4a4945eab91cc6)), closes [#2106](https://github.com/ScriptedAlchemy/tracedecay/issues/2106)
* **daemon:** reuse worker threads and release mimalloc heaps ([#2295](https://github.com/ScriptedAlchemy/tracedecay/issues/2295)) ([450a55f](https://github.com/ScriptedAlchemy/tracedecay/commit/450a55fb4dd9ea142180a3a5321a67c9f3d1e243))
* **store:** compact lexical postings, symbol entries, and graph keys ([#2287](https://github.com/ScriptedAlchemy/tracedecay/issues/2287)) ([8feb940](https://github.com/ScriptedAlchemy/tracedecay/commit/8feb940c6e4ccd1c1db3d5ea0b70f99b507a2abe))

## [1.0.0-beta.55](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.54...v1.0.0-beta.55) (2026-09-27)


### Features

* **code-graph:** release idle serving graph engines ([#2196](https://github.com/ScriptedAlchemy/tracedecay/issues/2196)) ([7600a2c](https://github.com/ScriptedAlchemy/tracedecay/commit/7600a2c2dbe99a894e94c91be6477f78a2c5bcf6))
* **code-graph:** report and release the interactive catalog as an owner ([#2210](https://github.com/ScriptedAlchemy/tracedecay/issues/2210)) ([ac56f1e](https://github.com/ScriptedAlchemy/tracedecay/commit/ac56f1e86c7ea68f905dcb6b3923af386c4803a8))
* **code-index:** shed retained state before refusing a text build ([#2198](https://github.com/ScriptedAlchemy/tracedecay/issues/2198)) ([2279c4e](https://github.com/ScriptedAlchemy/tracedecay/commit/2279c4e5a4c37238eab57ebfed681e1dcd922fde))
* **contracts:** carry the reset-required store as typed problem detail ([#2283](https://github.com/ScriptedAlchemy/tracedecay/issues/2283)) ([e681dea](https://github.com/ScriptedAlchemy/tracedecay/commit/e681dea9ae1e5423a5ea773e7b17733528a6f525))
* **contracts:** carry typed problem detail beside the message ([#2259](https://github.com/ScriptedAlchemy/tracedecay/issues/2259)) ([99b357d](https://github.com/ScriptedAlchemy/tracedecay/commit/99b357dbb16dd684e5db325f55df797316d3d837))
* **daemon:** free retained state through one memory authority ([#2194](https://github.com/ScriptedAlchemy/tracedecay/issues/2194)) ([f0afc1d](https://github.com/ScriptedAlchemy/tracedecay/commit/f0afc1d60051794ba093e1ab930555c87aeb011a))
* **doctor:** report the GitHub source with its remedy ([#2250](https://github.com/ScriptedAlchemy/tracedecay/issues/2250)) ([e3adbfb](https://github.com/ScriptedAlchemy/tracedecay/commit/e3adbfba17379b7ee8d9687bb1a5a89bfeba0d3e))
* **mcp:** render trailer and footer from every typed envelope ([#2192](https://github.com/ScriptedAlchemy/tracedecay/issues/2192)) ([fea536b](https://github.com/ScriptedAlchemy/tracedecay/commit/fea536b3088059a518890fe80bdf4d9048a42c2a))
* **mcp:** report a per-request store cost receipt ([#2214](https://github.com/ScriptedAlchemy/tracedecay/issues/2214)) ([9f1bd63](https://github.com/ScriptedAlchemy/tracedecay/commit/9f1bd63790ef0ba4790eaf4d46dc3f9b1933d1b5))
* **status:** add graph_ready wait state to tracedecay_status ([#2216](https://github.com/ScriptedAlchemy/tracedecay/issues/2216)) ([0351078](https://github.com/ScriptedAlchemy/tracedecay/commit/03510787d30adced8ac5ead231cafa1cd68d6672))
* **status:** wait for code-index readiness on tracedecay_status ([#2179](https://github.com/ScriptedAlchemy/tracedecay/issues/2179)) ([3e32f17](https://github.com/ScriptedAlchemy/tracedecay/commit/3e32f174a14af78a8046f9b98f04ca6b7efcf332))


### Bug Fixes

* **build:** set the macOS rustc wrapper only on macOS jobs ([#2232](https://github.com/ScriptedAlchemy/tracedecay/issues/2232)) ([27acfc0](https://github.com/ScriptedAlchemy/tracedecay/commit/27acfc009fb26f5480d3cd36e5aefe98153bf1b3)), closes [#2223](https://github.com/ScriptedAlchemy/tracedecay/issues/2223)
* **cli:** keep the installed version when post-update cannot run ([#2234](https://github.com/ScriptedAlchemy/tracedecay/issues/2234)) ([eea5a66](https://github.com/ScriptedAlchemy/tracedecay/commit/eea5a66db76f19a91e517b707df713201c9e8883))
* **cli:** report a tracked host without its CLI as pending ([#2233](https://github.com/ScriptedAlchemy/tracedecay/issues/2233)) ([9d9f2c6](https://github.com/ScriptedAlchemy/tracedecay/commit/9d9f2c61f37cf18ad0d085683a0d7d8a89f389cf))
* **cli:** resolve a relative --project-path against the CLI directory ([#2262](https://github.com/ScriptedAlchemy/tracedecay/issues/2262)) ([14caed2](https://github.com/ScriptedAlchemy/tracedecay/commit/14caed2d7d6c9f638a9e04b439231e8b99339171)), closes [#2241](https://github.com/ScriptedAlchemy/tracedecay/issues/2241)
* **cli:** type unredeemable cursors instead of unavailable ([#2269](https://github.com/ScriptedAlchemy/tracedecay/issues/2269)) ([bf0ddaf](https://github.com/ScriptedAlchemy/tracedecay/commit/bf0ddaf1927cf6dadd911a5219fa867ff20d5434))
* **code-index:** charge a generation re-decode against the budget ([#2254](https://github.com/ScriptedAlchemy/tracedecay/issues/2254)) ([07e4a8a](https://github.com/ScriptedAlchemy/tracedecay/commit/07e4a8ac25543d3005bf0582642047a6a9d3c667))
* **code-index:** judge the clone census by source evidence only ([#2188](https://github.com/ScriptedAlchemy/tracedecay/issues/2188)) ([fd371a2](https://github.com/ScriptedAlchemy/tracedecay/commit/fd371a23007d757d8afbf660500ccea7ba19d6ed))
* **code-index:** resolve calls through block-scoped use ([#2272](https://github.com/ScriptedAlchemy/tracedecay/issues/2272)) ([56839b9](https://github.com/ScriptedAlchemy/tracedecay/commit/56839b98a935eb5e8f22add96fe20758cb534473))
* **code-index:** resolve cfg variants and item-list macro bodies ([#2256](https://github.com/ScriptedAlchemy/tracedecay/issues/2256)) ([d70368d](https://github.com/ScriptedAlchemy/tracedecay/commit/d70368df0a7a4b85d059d5475273398d540393a6)), closes [#2130](https://github.com/ScriptedAlchemy/tracedecay/issues/2130)
* **code-index:** retry a memory-refused graph when memory is given back ([#2209](https://github.com/ScriptedAlchemy/tracedecay/issues/2209)) ([92f4b97](https://github.com/ScriptedAlchemy/tracedecay/commit/92f4b97532682b28f969afdb64c9a1c28a7067fb))
* **code-index:** scope the worker runtime to its owner ([#2197](https://github.com/ScriptedAlchemy/tracedecay/issues/2197)) ([8bb205b](https://github.com/ScriptedAlchemy/tracedecay/commit/8bb205b85bfa662f815860ed1819cf0ce8ff6c33))
* **code-index:** stop status reads from scheduling re-verification ([#2193](https://github.com/ScriptedAlchemy/tracedecay/issues/2193)) ([3f14b09](https://github.com/ScriptedAlchemy/tracedecay/commit/3f14b09babea8608beb62b082ba89fe73488756c))
* **code-index:** wake serving waiters on text owner install ([#2207](https://github.com/ScriptedAlchemy/tracedecay/issues/2207)) ([423ecbe](https://github.com/ScriptedAlchemy/tracedecay/commit/423ecbe06a9614f5202ed0313a3ff2646e68a42e))
* **configuration:** provision the GitHub origin source binding ([#2221](https://github.com/ScriptedAlchemy/tracedecay/issues/2221)) ([83f73d3](https://github.com/ScriptedAlchemy/tracedecay/commit/83f73d3c99f60c541cc4714f4329581137ad6067))
* **contracts:** check the generated SDK sources in contracts:check ([#2189](https://github.com/ScriptedAlchemy/tracedecay/issues/2189)) ([c70b865](https://github.com/ScriptedAlchemy/tracedecay/commit/c70b865c579a1ac52c4c4863f84e6b5643b42175)), closes [#2167](https://github.com/ScriptedAlchemy/tracedecay/issues/2167)
* **contracts:** sort symbol-graph touched files by path ([#2276](https://github.com/ScriptedAlchemy/tracedecay/issues/2276)) ([eedc714](https://github.com/ScriptedAlchemy/tracedecay/commit/eedc714bf5f166e670fa4b63281c0ef04c51534f)), closes [#2274](https://github.com/ScriptedAlchemy/tracedecay/issues/2274)
* **daemon:** mount the profile LCM on projectless transcript ingest ([#2212](https://github.com/ScriptedAlchemy/tracedecay/issues/2212)) ([d85ec58](https://github.com/ScriptedAlchemy/tracedecay/commit/d85ec58003f6b8b981d1e95bafe6376f0125f0bd)), closes [#2187](https://github.com/ScriptedAlchemy/tracedecay/issues/2187)
* **daemon:** serve reset-required stores as a typed state ([#2263](https://github.com/ScriptedAlchemy/tracedecay/issues/2263)) ([e2e6e18](https://github.com/ScriptedAlchemy/tracedecay/commit/e2e6e185753e07c4506e49a8edc6c2549f93138b)), closes [#2230](https://github.com/ScriptedAlchemy/tracedecay/issues/2230)
* **dashboard:** mount session authorities once the project opens ([#2239](https://github.com/ScriptedAlchemy/tracedecay/issues/2239)) ([08a6807](https://github.com/ScriptedAlchemy/tracedecay/commit/08a680737118b12495df34cd74988dbd918192a7))
* delete backup commands and copy-based remote restore ([#2177](https://github.com/ScriptedAlchemy/tracedecay/issues/2177)) ([0708270](https://github.com/ScriptedAlchemy/tracedecay/commit/07082703162eedffd8a38aed155d5c58dfc3d9af))
* **delivery:** name pull requests by their repository number ([#2249](https://github.com/ScriptedAlchemy/tracedecay/issues/2249)) ([a64cd76](https://github.com/ScriptedAlchemy/tracedecay/commit/a64cd769b56e362dddb1cd69ac4eb168b34b493d))
* **delivery:** quarantine review bodies per comment ([#2203](https://github.com/ScriptedAlchemy/tracedecay/issues/2203)) ([8e733c0](https://github.com/ScriptedAlchemy/tracedecay/commit/8e733c02d0012bdde16a64f5cce6868996c38bc5))
* **feedback:** admit a cycle's own in-cycle provider reads ([#2248](https://github.com/ScriptedAlchemy/tracedecay/issues/2248)) ([a13adb5](https://github.com/ScriptedAlchemy/tracedecay/commit/a13adb52de3e7a1828f29a8aa073fb026a9d996a)), closes [#2218](https://github.com/ScriptedAlchemy/tracedecay/issues/2218)
* **feedback:** answer the first advisory cycle after a reopen ([#2228](https://github.com/ScriptedAlchemy/tracedecay/issues/2228)) ([dfb4ef4](https://github.com/ScriptedAlchemy/tracedecay/commit/dfb4ef469a0ebb14fff41bded8e8ff933755a334))
* **handoff:** create the grant store in the registered session schema ([#2238](https://github.com/ScriptedAlchemy/tracedecay/issues/2238)) ([60327b0](https://github.com/ScriptedAlchemy/tracedecay/commit/60327b0263039ca62fa7e02a7330729fc49a339f))
* **hermes:** admit turn callbacks through the observation authority ([#2235](https://github.com/ScriptedAlchemy/tracedecay/issues/2235)) ([fe6b7fd](https://github.com/ScriptedAlchemy/tracedecay/commit/fe6b7fd469ff5313693d310e1cd8c9ca230099c3)), closes [#2206](https://github.com/ScriptedAlchemy/tracedecay/issues/2206)
* **lcm:** report payload GC on empty stores; drop writer snapshots ([#2208](https://github.com/ScriptedAlchemy/tracedecay/issues/2208)) ([7346310](https://github.com/ScriptedAlchemy/tracedecay/commit/7346310e6998cf75b0e280ba0b95f93fbb697934))
* make Windows OS-matrix root identity and fs checks green ([#2191](https://github.com/ScriptedAlchemy/tracedecay/issues/2191)) ([afec152](https://github.com/ScriptedAlchemy/tracedecay/commit/afec1527f5e8126569fcbbbb2150179a231caa0a))
* **registry:** report default and HEAD branches in separate fields ([#2195](https://github.com/ScriptedAlchemy/tracedecay/issues/2195)) ([59fba30](https://github.com/ScriptedAlchemy/tracedecay/commit/59fba30022d74a369ea0a89e2e34ccd64877819a))
* **sessions:** converge git evidence in one publication per pass ([#2184](https://github.com/ScriptedAlchemy/tracedecay/issues/2184)) ([15a43ba](https://github.com/ScriptedAlchemy/tracedecay/commit/15a43ba7f15c88b240d3e371a380074e60363e0c))
* **sessions:** store Git evidence as per-session rows ([#2202](https://github.com/ScriptedAlchemy/tracedecay/issues/2202)) ([1b8ca37](https://github.com/ScriptedAlchemy/tracedecay/commit/1b8ca37877818b001ee622a92a3e220378bf0065)), closes [#2141](https://github.com/ScriptedAlchemy/tracedecay/issues/2141)
* **status:** report a project without a GitHub origin as absent ([#2260](https://github.com/ScriptedAlchemy/tracedecay/issues/2260)) ([6df7c4f](https://github.com/ScriptedAlchemy/tracedecay/commit/6df7c4f86053c9b38c8920e3c5024322cc95a36b)), closes [#2244](https://github.com/ScriptedAlchemy/tracedecay/issues/2244)
* **status:** report only the project's own resident memory owners ([#2220](https://github.com/ScriptedAlchemy/tracedecay/issues/2220)) ([6bc4a3b](https://github.com/ScriptedAlchemy/tracedecay/commit/6bc4a3b8e88b97ce162ae7933562d4dc03850549)), closes [#2205](https://github.com/ScriptedAlchemy/tracedecay/issues/2205)
* **storage:** drop corrupt-config copy and name daemon stop on reset ([#2204](https://github.com/ScriptedAlchemy/tracedecay/issues/2204)) ([da126a6](https://github.com/ScriptedAlchemy/tracedecay/commit/da126a6ec12e5e2bb4e619e7e24eaed33755ffc5))
* **store:** drop the dead handoff table from the graph store ([#2261](https://github.com/ScriptedAlchemy/tracedecay/issues/2261)) ([c796c11](https://github.com/ScriptedAlchemy/tracedecay/commit/c796c1132a76cd9f28ea01566fffaa43a1237b12))


### Performance Improvements

* **code-extraction:** hold clone token streams compactly ([#2237](https://github.com/ScriptedAlchemy/tracedecay/issues/2237)) ([0bece17](https://github.com/ScriptedAlchemy/tracedecay/commit/0bece17d9888912ff058f3c0d523a726b01524cd))
* **code-index:** build code-graph rows from sealed segments ([#2271](https://github.com/ScriptedAlchemy/tracedecay/issues/2271)) ([beefa81](https://github.com/ScriptedAlchemy/tracedecay/commit/beefa817c900c2ac8697e68a516f1f0e4ee4fe22))
* **code-index:** drop the read bundle and lexical import copies ([#2185](https://github.com/ScriptedAlchemy/tracedecay/issues/2185)) ([17274b3](https://github.com/ScriptedAlchemy/tracedecay/commit/17274b3a448336e6fdfef6745e28a6996e6bab77)), closes [#1103](https://github.com/ScriptedAlchemy/tracedecay/issues/1103)
* **code-index:** enumerate relation keys without entity reads ([#2224](https://github.com/ScriptedAlchemy/tracedecay/issues/2224)) ([aba3191](https://github.com/ScriptedAlchemy/tracedecay/commit/aba31911525a24bdfacabd773eea41fab4155637)), closes [#2129](https://github.com/ScriptedAlchemy/tracedecay/issues/2129)
* **code-index:** make the seal the build's one durable point ([#2186](https://github.com/ScriptedAlchemy/tracedecay/issues/2186)) ([83ea014](https://github.com/ScriptedAlchemy/tracedecay/commit/83ea01423476f7bcdcda3adc0a65c68df9c6a8dc)), closes [#2131](https://github.com/ScriptedAlchemy/tracedecay/issues/2131)
* **code-index:** resolve trait dispatch from relation keys ([#2243](https://github.com/ScriptedAlchemy/tracedecay/issues/2243)) ([6a4635f](https://github.com/ScriptedAlchemy/tracedecay/commit/6a4635f780f7723a604c227d2969a86acd6c51e2)), closes [#2226](https://github.com/ScriptedAlchemy/tracedecay/issues/2226)
* **dashboard:** serve strata from catalog-folded file dependencies ([#2240](https://github.com/ScriptedAlchemy/tracedecay/issues/2240)) ([6b0e862](https://github.com/ScriptedAlchemy/tracedecay/commit/6b0e862a2edff17a3de8031b4506841276781aaf))
* **graph-db:** store each code edge as one relation row ([#2277](https://github.com/ScriptedAlchemy/tracedecay/issues/2277)) ([718d251](https://github.com/ScriptedAlchemy/tracedecay/commit/718d251873a0700053a509f31e753c477cec2dd2)), closes [#1103](https://github.com/ScriptedAlchemy/tracedecay/issues/1103)
* **graph-db:** store relation identities once, on the locator ([#2268](https://github.com/ScriptedAlchemy/tracedecay/issues/2268)) ([fd9fd06](https://github.com/ScriptedAlchemy/tracedecay/commit/fd9fd06531332bc43ec5bc86a904916ed86c8e71)), closes [#1103](https://github.com/ScriptedAlchemy/tracedecay/issues/1103)
* **graph-db:** store unique keys as binary namespace-id keys ([#2257](https://github.com/ScriptedAlchemy/tracedecay/issues/2257)) ([6554ff1](https://github.com/ScriptedAlchemy/tracedecay/commit/6554ff19012941339b4e0ee794b45199c1f8037b)), closes [#1103](https://github.com/ScriptedAlchemy/tracedecay/issues/1103)
* **graph-db:** stream the sealed store build one column at a time ([#2282](https://github.com/ScriptedAlchemy/tracedecay/issues/2282)) ([8090d37](https://github.com/ScriptedAlchemy/tracedecay/commit/8090d37d664744d47c5d7c64e3a6a1657552e14e))
* **query:** eliminate repeated graph enumeration ([e02eb55](https://github.com/ScriptedAlchemy/tracedecay/commit/e02eb5523619351ea41ebcbc58686a4b27e7d3c7))

## [1.0.0-beta.54](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.53...v1.0.0-beta.54) (2026-09-26)


### ⚠ BREAKING CHANGES

* delete identity/config legacy paths; refuse old layouts ([#2134](https://github.com/ScriptedAlchemy/tracedecay/issues/2134))
* **sessions:** `TRACEDECAY_{CURSOR,CODEX}_SUMMARY_{MODEL,TIMEOUT_SECS}` and `TRACEDECAY_CURSOR_SUMMARY_WORKSPACE` no longer tune summarizers; set `model` and `timeout_secs` on the `lcm.summarizer_executables.v1` entry.

### Features

* **agent-hosts:** add Factory Droid integration ([#2021](https://github.com/ScriptedAlchemy/tracedecay/issues/2021)) ([160d0e6](https://github.com/ScriptedAlchemy/tracedecay/commit/160d0e6fa7564fe19a26b523f2cf2bd5cd8c40b5))
* **agent-hosts:** add first-party Pi integration ([#2013](https://github.com/ScriptedAlchemy/tracedecay/issues/2013)) ([1591b31](https://github.com/ScriptedAlchemy/tracedecay/commit/1591b314dcec670b9bb1ef4828bed7ece9edb635))
* **code-index:** publish owner activity signals and await them in tests ([#2107](https://github.com/ScriptedAlchemy/tracedecay/issues/2107)) ([802e84c](https://github.com/ScriptedAlchemy/tracedecay/commit/802e84cca3f9e73072e9b15d0d53b9712b8d2a3d))
* **dashboard:** serve agent usage under a PR and Brain symbol kinds ([#2120](https://github.com/ScriptedAlchemy/tracedecay/issues/2120)) ([9a85099](https://github.com/ScriptedAlchemy/tracedecay/commit/9a8509974bccdc6ef5ace2b8e24e9a02d833e386))
* **pi:** prove Pi hooks, name analytics host, ingest sessions ([#2069](https://github.com/ScriptedAlchemy/tracedecay/issues/2069)) ([622467e](https://github.com/ScriptedAlchemy/tracedecay/commit/622467e6d2c1daef8b71e20af2f5735072955eaa))
* **scripts:** own lane cleanup with squash-aware worktree GC ([#2079](https://github.com/ScriptedAlchemy/tracedecay/issues/2079)) ([78ff33e](https://github.com/ScriptedAlchemy/tracedecay/commit/78ff33efe2b925bf8aac83f40c6b8461443c8713))
* **sessions:** bind subagent forks to the host spawning call ([#2154](https://github.com/ScriptedAlchemy/tracedecay/issues/2154)) ([92e490c](https://github.com/ScriptedAlchemy/tracedecay/commit/92e490c2c1b7d3c987331db8b72455f62e7a3b5a))


### Bug Fixes

* allow 8-arg rmcp helpers; drop doctor catalog-size pin ([21c64a2](https://github.com/ScriptedAlchemy/tracedecay/commit/21c64a2eea3e6939bb26443a3dbdbd8e5890cb43))
* **automation:** reset refused effect journal and index shapes ([#2061](https://github.com/ScriptedAlchemy/tracedecay/issues/2061)) ([a9dedc7](https://github.com/ScriptedAlchemy/tracedecay/commit/a9dedc78e58268fb06f01e9c9b2dc682ba1ea293))
* **automation:** reset released persisted shapes, drop readers ([#2148](https://github.com/ScriptedAlchemy/tracedecay/issues/2148)) ([c8a727d](https://github.com/ScriptedAlchemy/tracedecay/commit/c8a727d60bdde6c94e50da710bb33316fd419ba4))
* **build:** pin macOS ad-hoc designated requirement ([c3e35ac](https://github.com/ScriptedAlchemy/tracedecay/commit/c3e35ac75f4562210475edd91578b5197c6480f8))
* **build:** pin macOS ad-hoc designated requirement ([c21747b](https://github.com/ScriptedAlchemy/tracedecay/commit/c21747bed7a16a2c8b3ce8ed72c02deb2c1102ae))
* **build:** re-sign tracedecay after release strip ([26b43e3](https://github.com/ScriptedAlchemy/tracedecay/commit/26b43e39341d41b81bc264e83ddeaff33ce95f51))
* **build:** re-sign tracedecay after release strip ([5d77fa9](https://github.com/ScriptedAlchemy/tracedecay/commit/5d77fa95e9357df5a29ebb8bcac5d2d6a0e2d8df))
* **build:** share kache entries across pnpm worktrees; document Cargo flows ([#2144](https://github.com/ScriptedAlchemy/tracedecay/issues/2144)) ([70aec44](https://github.com/ScriptedAlchemy/tracedecay/commit/70aec44dbd39a49fa79a615ac5be16620aefbad4))
* **build:** sign tracedecay when cargo omits -o ([4217396](https://github.com/ScriptedAlchemy/tracedecay/commit/4217396c3ca58857910e84c853d4f15bd78fdf2e))
* **build:** sign tracedecay when cargo omits -o ([d44b65c](https://github.com/ScriptedAlchemy/tracedecay/commit/d44b65c3bc305c8a617a7bd0f802199091021c88))
* **build:** stable macOS codesign id and worktree scan ([abe9ba0](https://github.com/ScriptedAlchemy/tracedecay/commit/abe9ba0127adf6a5a57f98644e9b193a6e7d18a1))
* **build:** stable macOS codesign id and worktree scan ([62f4372](https://github.com/ScriptedAlchemy/tracedecay/commit/62f4372623c191feb6ba5c54b7bbfff7d05e5c50))
* **cli:** Kimi operator exit and refresh cancel receipt ([876e23d](https://github.com/ScriptedAlchemy/tracedecay/commit/876e23d722026c05d5dcdaed5c90ce051d6e4ebb))
* **clippy:** allow many-arg windows broker serving helpers ([f4d9e45](https://github.com/ScriptedAlchemy/tracedecay/commit/f4d9e45b6a8988447e95a7d8b2bbcfe3090c9637))
* **clippy:** macOS and [#2095](https://github.com/ScriptedAlchemy/tracedecay/issues/2095) clippy blockers ([ed77183](https://github.com/ScriptedAlchemy/tracedecay/commit/ed77183fdf1210ec588798c95e57157718633dc0))
* **clippy:** silence macOS-only dead code in memory log and upgrade ([e09e2ab](https://github.com/ScriptedAlchemy/tracedecay/commit/e09e2ab46d25f5e6733d468e881441a90877df86))
* **cli:** type host sweep outcomes and exit truthfully ([#2075](https://github.com/ScriptedAlchemy/tracedecay/issues/2075)) ([562aad8](https://github.com/ScriptedAlchemy/tracedecay/commit/562aad8f370a693c105628e2bce52803cc88b909))
* **code-extraction:** index `use ::krate` paths like their bare form ([#2171](https://github.com/ScriptedAlchemy/tracedecay/issues/2171)) ([4c9360b](https://github.com/ScriptedAlchemy/tracedecay/commit/4c9360b7ec1a86238c36798ce798ae3c068aed0f)), closes [#2114](https://github.com/ScriptedAlchemy/tracedecay/issues/2114)
* **code-index:** bind TS same-module exports and scope shadowing ([#2070](https://github.com/ScriptedAlchemy/tracedecay/issues/2070)) ([97c5a7c](https://github.com/ScriptedAlchemy/tracedecay/commit/97c5a7c094650c3f8b53c4d2627a1d4842d803ac))
* **code-index:** bind TypeScript default and namespace imports ([#2142](https://github.com/ScriptedAlchemy/tracedecay/issues/2142)) ([e489466](https://github.com/ScriptedAlchemy/tracedecay/commit/e489466972d6aa7e6b18e8236292b39ca9b7ae07))
* **code-index:** collect a killed compaction's rollback journal ([#2166](https://github.com/ScriptedAlchemy/tracedecay/issues/2166)) ([acf5621](https://github.com/ScriptedAlchemy/tracedecay/commit/acf562185adc4c2273a500d00a297fa2b1ade535)), closes [#2127](https://github.com/ScriptedAlchemy/tracedecay/issues/2127)
* **code-index:** park reproducing failures instead of indexing forever ([#2124](https://github.com/ScriptedAlchemy/tracedecay/issues/2124)) ([2e286fe](https://github.com/ScriptedAlchemy/tracedecay/commit/2e286fe63a155b27fabd49c023bac84d86508b44)), closes [#2057](https://github.com/ScriptedAlchemy/tracedecay/issues/2057)
* **code-index:** refuse queries on a parked worktree without retry ([#2174](https://github.com/ScriptedAlchemy/tracedecay/issues/2174)) ([2da5e69](https://github.com/ScriptedAlchemy/tracedecay/commit/2da5e699066d8cee2eae6b6d563105bd2847d252)), closes [#2128](https://github.com/ScriptedAlchemy/tracedecay/issues/2128)
* **code-index:** seal the clone census into the lexical artifact ([#2087](https://github.com/ScriptedAlchemy/tracedecay/issues/2087)) ([0d66e04](https://github.com/ScriptedAlchemy/tracedecay/commit/0d66e042c5cc6094846db42046a23e2d9832f788))
* **codex:** retire released plugin skills and refuse foreign ones ([#2043](https://github.com/ScriptedAlchemy/tracedecay/issues/2043)) ([af7f15e](https://github.com/ScriptedAlchemy/tracedecay/commit/af7f15e8c32ec6a1f9e3e4c8487e3c24afd25ac0))
* **configuration:** retire sync.orphan_db_gc_days.v1 setting key ([#2047](https://github.com/ScriptedAlchemy/tracedecay/issues/2047)) ([cb37c63](https://github.com/ScriptedAlchemy/tracedecay/commit/cb37c630df528addbd265a2431dae4a3755a4c13))
* **context:** return admitted anchor sites and count what was returned ([#2090](https://github.com/ScriptedAlchemy/tracedecay/issues/2090)) ([f145ee3](https://github.com/ScriptedAlchemy/tracedecay/commit/f145ee352f744d7c4af7a282e45d868da90c1fd5)), closes [#2024](https://github.com/ScriptedAlchemy/tracedecay/issues/2024)
* **daemon-control:** size service memory limits from physical RAM ([#2133](https://github.com/ScriptedAlchemy/tracedecay/issues/2133)) ([ed2d4b3](https://github.com/ScriptedAlchemy/tracedecay/commit/ed2d4b35bd2ead98e42f4bd29be27c71bf165b22)), closes [#2052](https://github.com/ScriptedAlchemy/tracedecay/issues/2052)
* **daemon:** allow eight-arg routed rmcp connection helpers ([69c2c76](https://github.com/ScriptedAlchemy/tracedecay/commit/69c2c76c1e76a90eaf3f96801f1532a773b0cde8)), closes [#2048](https://github.com/ScriptedAlchemy/tracedecay/issues/2048)
* **daemon:** deliver early shutdown without waiting on scheduler maps ([#2170](https://github.com/ScriptedAlchemy/tracedecay/issues/2170)) ([f897428](https://github.com/ScriptedAlchemy/tracedecay/commit/f897428e5131a368c5a82cf28bbd0fb8617f0d72))
* **daemon:** isolate blocked repository discovery ([91a2a74](https://github.com/ScriptedAlchemy/tracedecay/commit/91a2a74e719972b094553d0f68d3774d062b0aec))
* **daemon:** isolate blocked repository discovery ([418a6fb](https://github.com/ScriptedAlchemy/tracedecay/commit/418a6fbc033bc44caa43b5eddfdd4863337f7158))
* **daemon:** lead status with the daemon state, not systemd ([#2095](https://github.com/ScriptedAlchemy/tracedecay/issues/2095)) ([d4b6950](https://github.com/ScriptedAlchemy/tracedecay/commit/d4b6950124977238570f8235969c963477b303c1))
* **daemon:** make macOS service and path-alias tests pass ([#2042](https://github.com/ScriptedAlchemy/tracedecay/issues/2042)) ([fdf5a37](https://github.com/ScriptedAlchemy/tracedecay/commit/fdf5a37e39b883e2759e3441207bbde8b4d4445d))
* **daemon:** name blocked checkout in discovery deferral ([d639ff3](https://github.com/ScriptedAlchemy/tracedecay/commit/d639ff3aad523337e64ea77459516b64c3504b25))
* **daemon:** queue same-project source edits and branch lifecycles ([#2175](https://github.com/ScriptedAlchemy/tracedecay/issues/2175)) ([051a83b](https://github.com/ScriptedAlchemy/tracedecay/commit/051a83b8b97928f0f588e0d4ba9a5f6c65255559))
* **daemon:** serve registry reads without project warmup ([#2072](https://github.com/ScriptedAlchemy/tracedecay/issues/2072)) ([fde5adf](https://github.com/ScriptedAlchemy/tracedecay/commit/fde5adfbc785310030b970adb1f8ddf134111f4d)), closes [#2026](https://github.com/ScriptedAlchemy/tracedecay/issues/2026)
* **dashboard:** answer graph reads without a whole-census load ([#2140](https://github.com/ScriptedAlchemy/tracedecay/issues/2140)) ([ec9eb1a](https://github.com/ScriptedAlchemy/tracedecay/commit/ec9eb1a2be10a41bfa480418771154118ca16290))
* **dashboard:** audit real fixtures; keep Brain rail rows inside ([#2074](https://github.com/ScriptedAlchemy/tracedecay/issues/2074)) ([53ed211](https://github.com/ScriptedAlchemy/tracedecay/commit/53ed21150681b23e2c30ece01ea2695a3759014f)), closes [#2038](https://github.com/ScriptedAlchemy/tracedecay/issues/2038) [#2039](https://github.com/ScriptedAlchemy/tracedecay/issues/2039)
* **dashboard:** bound Loom reads to the page and type their timeouts ([#2119](https://github.com/ScriptedAlchemy/tracedecay/issues/2119)) ([0adb82c](https://github.com/ScriptedAlchemy/tracedecay/commit/0adb82c5cb716c8597be1d67ac6e6366953e0169)), closes [#2035](https://github.com/ScriptedAlchemy/tracedecay/issues/2035)
* **dashboard:** clear field hover when the pointer leaves a mark ([#2028](https://github.com/ScriptedAlchemy/tracedecay/issues/2028)) ([4822c9e](https://github.com/ScriptedAlchemy/tracedecay/commit/4822c9e4badeaee609a677e760a9956b775593d3))
* **dashboard:** repair defects found in the dashboard proof sweep ([#2046](https://github.com/ScriptedAlchemy/tracedecay/issues/2046)) ([6db084d](https://github.com/ScriptedAlchemy/tracedecay/commit/6db084dcb7acb24dedf1937398e8a0d38f2a9583))
* **delivery:** admit PRs on any-language and fork-headed checkouts ([#2173](https://github.com/ScriptedAlchemy/tracedecay/issues/2173)) ([1016f47](https://github.com/ScriptedAlchemy/tracedecay/commit/1016f47e6ba2cf53cac938d68266332fb50ef95c))
* **diagnostics:** check the tsconfig that owns a TypeScript file ([#2068](https://github.com/ScriptedAlchemy/tracedecay/issues/2068)) ([2b17c74](https://github.com/ScriptedAlchemy/tracedecay/commit/2b17c74611a8f55b7dda0914dfab9d37a63dc4ce)), closes [#2025](https://github.com/ScriptedAlchemy/tracedecay/issues/2025)
* **feedback:** keep the typed handle-store cause in cycle errors ([#2147](https://github.com/ScriptedAlchemy/tracedecay/issues/2147)) ([53014e3](https://github.com/ScriptedAlchemy/tracedecay/commit/53014e38678443a9f1d9b18c181b123329c34984))
* **hooks:** let the daemon own admission ledgers and wait for spools ([#2135](https://github.com/ScriptedAlchemy/tracedecay/issues/2135)) ([e7ff155](https://github.com/ScriptedAlchemy/tracedecay/commit/e7ff15503aeaa60a02e422ab52a09d995254f5eb))
* **hooks:** widen spool lock wait on macOS for F_FULLFSYNC cost ([467540e](https://github.com/ScriptedAlchemy/tracedecay/commit/467540ebfca033f89a2a06ac8cf077241e83714b))
* **hooks:** widen spool lock wait on macOS for F_FULLFSYNC cost ([682b47b](https://github.com/ScriptedAlchemy/tracedecay/commit/682b47b99bc92af90c022da09af43e62694ab4cc))
* **hosts:** adopt Claude installs and report unenrolled doctor ([62600a7](https://github.com/ScriptedAlchemy/tracedecay/commit/62600a7a0104cad406c7cc732c2d0563dc33f759))
* **hosts:** adopt Claude installs and report unenrolled doctor ([e7563ac](https://github.com/ScriptedAlchemy/tracedecay/commit/e7563ac344d2e7986f2960f36280b9b825ba23f0))
* **lcm:** resume parked summaries when the summarizer changes ([#2113](https://github.com/ScriptedAlchemy/tracedecay/issues/2113)) ([c58653d](https://github.com/ScriptedAlchemy/tracedecay/commit/c58653d2947ed0468e7e141770d12aac908b1ee8)), closes [#2054](https://github.com/ScriptedAlchemy/tracedecay/issues/2054)
* **lsp:** wait for operation tables instead of refusing busy ([#2088](https://github.com/ScriptedAlchemy/tracedecay/issues/2088)) ([d9d2e54](https://github.com/ScriptedAlchemy/tracedecay/commit/d9d2e5407f8fa34f51c6fe892f50b46803f1199e))
* **maintenance:** resolve registered graph scopes from the profile root ([#2145](https://github.com/ScriptedAlchemy/tracedecay/issues/2145)) ([7d9b91d](https://github.com/ScriptedAlchemy/tracedecay/commit/7d9b91d69e803926dd55d098c1b65b11be57485d))
* **observability:** record every storage-status sample per store ([#2169](https://github.com/ScriptedAlchemy/tracedecay/issues/2169)) ([ebe6edf](https://github.com/ScriptedAlchemy/tracedecay/commit/ebe6edfc7be89f9cb73255e7f4826bfd6bfdb06d))
* **pr-autotrack:** reset undecodable managed PR entries ([#2065](https://github.com/ScriptedAlchemy/tracedecay/issues/2065)) ([57ed366](https://github.com/ScriptedAlchemy/tracedecay/commit/57ed366c8b21c99cae24eb06c35e00ae4c8f70e8))
* **projection:** rebind session project_key without blocking catch-up ([3c5df79](https://github.com/ScriptedAlchemy/tracedecay/commit/3c5df79afe4c4cf317e6ae5c0417c336d8b28e1a))
* **projection:** upgrade LCM placeholder sessions during catch-up ([36f4d4c](https://github.com/ScriptedAlchemy/tracedecay/commit/36f4d4c5642c265c6d600bc351c01d511d673c79))
* **projection:** upgrade LCM placeholder sessions during catch-up ([67d7ed8](https://github.com/ScriptedAlchemy/tracedecay/commit/67d7ed85de5fc0398aedbb7d343ff39d3a48eaed))
* **registry:** report the checkout's live HEAD branch ([f454d99](https://github.com/ScriptedAlchemy/tracedecay/commit/f454d99f0039cc40c0c852a1943c68158efd2a27))
* **registry:** report the checkout's live HEAD branch ([9024ab0](https://github.com/ScriptedAlchemy/tracedecay/commit/9024ab03008fb38efac1871ad0add60c32a212fe)), closes [#2037](https://github.com/ScriptedAlchemy/tracedecay/issues/2037)
* repair [#863](https://github.com/ScriptedAlchemy/tracedecay/issues/863) fixture, hotspot, WAL and startup failures ([#2019](https://github.com/ScriptedAlchemy/tracedecay/issues/2019)) ([a3c2909](https://github.com/ScriptedAlchemy/tracedecay/commit/a3c29091b1aa58488f0625443e503136d0498cb6))
* restore lexical ranking strength and await typed Work retries ([#2022](https://github.com/ScriptedAlchemy/tracedecay/issues/2022)) ([67c6336](https://github.com/ScriptedAlchemy/tracedecay/commit/67c6336b894a952d9c33cf83afc1b97fc5555dd8)), closes [#863](https://github.com/ScriptedAlchemy/tracedecay/issues/863)
* **retention:** collect retired branches/*.db store layout ([#2094](https://github.com/ScriptedAlchemy/tracedecay/issues/2094)) ([8ee8c25](https://github.com/ScriptedAlchemy/tracedecay/commit/8ee8c2503875f6dd358ce6a14d2ba24a55b16fd9))
* **runtime-core:** add production discovery-block probe stub ([2567a0e](https://github.com/ScriptedAlchemy/tracedecay/commit/2567a0ed9469bc72f844d3fa8780ecdf87495d87))
* **runtime-core:** add production discovery-block probe stub ([c28d0ad](https://github.com/ScriptedAlchemy/tracedecay/commit/c28d0ad6ee7672cf498d22de079e596e916c4891))
* **scripts:** find the user manager from non-login shells ([#2080](https://github.com/ScriptedAlchemy/tracedecay/issues/2080)) ([afd6172](https://github.com/ScriptedAlchemy/tracedecay/commit/afd6172c7652a39c8a598df0be4066502fbd47d1))
* **scripts:** refuse worktree GC on a shallow repository ([#2099](https://github.com/ScriptedAlchemy/tracedecay/issues/2099)) ([ad14df3](https://github.com/ScriptedAlchemy/tracedecay/commit/ad14df37e4ec06dbf27dc2596b460b62c97fd6c4))
* **session-memory:** queue response-handle writers on the root lock ([#2116](https://github.com/ScriptedAlchemy/tracedecay/issues/2116)) ([b1a100b](https://github.com/ScriptedAlchemy/tracedecay/commit/b1a100bbe25be59d9469019c85aacb91eda9f4a6))
* **sessions:** begin refresh at the committed frontier ([#2152](https://github.com/ScriptedAlchemy/tracedecay/issues/2152)) ([c4ad179](https://github.com/ScriptedAlchemy/tracedecay/commit/c4ad179da3b79cd05fcca39d60f4b91b00676180))
* **sessions:** keep a finished refresh receipt on cancel ([5e2cb98](https://github.com/ScriptedAlchemy/tracedecay/commit/5e2cb9801dc5a14c06c9862e67611dec5e2681c7))
* **sessions:** page the Cursor transcript sweep with a durable frontier ([#2160](https://github.com/ScriptedAlchemy/tracedecay/issues/2160)) ([77f9a51](https://github.com/ScriptedAlchemy/tracedecay/commit/77f9a515f526210d674d50679aafc7430b089145))
* **sessions:** rebuild pre-index Git evidence heads during convergence ([#2044](https://github.com/ScriptedAlchemy/tracedecay/issues/2044)) ([c6f0154](https://github.com/ScriptedAlchemy/tracedecay/commit/c6f01540bb0e404aab7785d44988fa4ca42efaaa))
* **sessions:** skip Cursor subagent top-level copies past the walk cap ([#2102](https://github.com/ScriptedAlchemy/tracedecay/issues/2102)) ([2982ecf](https://github.com/ScriptedAlchemy/tracedecay/commit/2982ecfc22d6cc74a416b8ad96ba5423faa6bea1))
* **sessions:** tune LCM summarizers only through configuration ([#2089](https://github.com/ScriptedAlchemy/tracedecay/issues/2089)) ([21766f6](https://github.com/ScriptedAlchemy/tracedecay/commit/21766f6fef3ce4c66f5ade3090a544091e03a984))
* stop keeping database copies and leftover test homes ([#2143](https://github.com/ScriptedAlchemy/tracedecay/issues/2143)) ([26e63ce](https://github.com/ScriptedAlchemy/tracedecay/commit/26e63ce79582e750723a6bf3e311ba01638eab33))
* **test:** add dropped_sites to lexical route receipt fixtures ([f6cbe1d](https://github.com/ScriptedAlchemy/tracedecay/commit/f6cbe1db905ac872bead0864cf502fd496a0c16a))
* **test:** add dropped_sites to lexical route receipt fixtures ([2879f1c](https://github.com/ScriptedAlchemy/tracedecay/commit/2879f1c53a78ddafa3c85f871e51f22016b985ef))
* **tests:** kill fixture daemons when their test process dies ([#2092](https://github.com/ScriptedAlchemy/tracedecay/issues/2092)) ([e483ab5](https://github.com/ScriptedAlchemy/tracedecay/commit/e483ab55db4e97ae9440e23bee8216a9724c4929)), closes [#2051](https://github.com/ScriptedAlchemy/tracedecay/issues/2051)
* **work:** answer an absent Work graph as a typed state, not a denial ([#2150](https://github.com/ScriptedAlchemy/tracedecay/issues/2150)) ([e580d11](https://github.com/ScriptedAlchemy/tracedecay/commit/e580d1150cd8b53ee8bdcfcea2b4149f4bd6aeab))


### Performance Improvements

* **code-index:** cut redundant n-gram and clone-digest work ([#2023](https://github.com/ScriptedAlchemy/tracedecay/issues/2023)) ([45e7d20](https://github.com/ScriptedAlchemy/tracedecay/commit/45e7d20dfcdb9fc868687742da239a81402eb6fd))
* **code-index:** stop decoded generations owning per-token names ([#2118](https://github.com/ScriptedAlchemy/tracedecay/issues/2118)) ([775661e](https://github.com/ScriptedAlchemy/tracedecay/commit/775661e491f2fa720380c8a9f1b7d2caa4f65c8f))
* **code-index:** store segment facts once, cut journal churn ([eac2322](https://github.com/ScriptedAlchemy/tracedecay/commit/eac2322033a9810506ead08087ac80a1cff9d28d))
* **graph:** rank Cortex hubs from catalog-recorded degrees ([#2055](https://github.com/ScriptedAlchemy/tracedecay/issues/2055)) ([2ee728d](https://github.com/ScriptedAlchemy/tracedecay/commit/2ee728d21c0d4111f480e9c8d25629a71d9de3e1))
* **mcp:** cut per-poll status, monitor and handle writes ([#2111](https://github.com/ScriptedAlchemy/tracedecay/issues/2111)) ([9a29edf](https://github.com/ScriptedAlchemy/tracedecay/commit/9a29edf8e6d30c48b780f9eae77141b002dd6a8e))
* **scripts:** skip squash diffs whose paths no landed commit touches ([#2086](https://github.com/ScriptedAlchemy/tracedecay/issues/2086)) ([dbf7f13](https://github.com/ScriptedAlchemy/tracedecay/commit/dbf7f13a258f1e4195cd9d585d60bacef45a9061))


### Code Refactoring

* delete identity/config legacy paths; refuse old layouts ([#2134](https://github.com/ScriptedAlchemy/tracedecay/issues/2134)) ([937b85d](https://github.com/ScriptedAlchemy/tracedecay/commit/937b85d334ae848fa9f4b4e416e58ba731101bc3))

## [1.0.0-beta.53](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.52...v1.0.0-beta.53) (2026-09-25)


### Bug Fixes

* **code-index:** compute the clone census off the status path ([#2017](https://github.com/ScriptedAlchemy/tracedecay/issues/2017)) ([7cf1a4f](https://github.com/ScriptedAlchemy/tracedecay/commit/7cf1a4fff10541d7a91b167ca1b60a0b75d02df5)), closes [#2016](https://github.com/ScriptedAlchemy/tracedecay/issues/2016)
* **code-index:** stop copying test attribution per ready query ([#2011](https://github.com/ScriptedAlchemy/tracedecay/issues/2011)) ([70c91ca](https://github.com/ScriptedAlchemy/tracedecay/commit/70c91ca9415b4fa4a732dd1399ed649a90f6ef33)), closes [#2001](https://github.com/ScriptedAlchemy/tracedecay/issues/2001)
* **daemon:** deliver dropped hooks; compact artifact in one write ([#2014](https://github.com/ScriptedAlchemy/tracedecay/issues/2014)) ([16a8914](https://github.com/ScriptedAlchemy/tracedecay/commit/16a891499444a0fbe0089650e1f025ab7c8e6e2d)), closes [#1226](https://github.com/ScriptedAlchemy/tracedecay/issues/1226)
* **graph-db:** open each serving graph once, never on the read path ([#2015](https://github.com/ScriptedAlchemy/tracedecay/issues/2015)) ([05221f4](https://github.com/ScriptedAlchemy/tracedecay/commit/05221f4232dff3aa6498a0dd8a2c3cbfcbb3cbb0)), closes [#2012](https://github.com/ScriptedAlchemy/tracedecay/issues/2012)
* **test:** repair full-lane isolation and stale failures ([#2009](https://github.com/ScriptedAlchemy/tracedecay/issues/2009)) ([2e963c5](https://github.com/ScriptedAlchemy/tracedecay/commit/2e963c56cb533e3cb5b5a4d3bc180740c78c1570))
* **test:** stop two fixtures from hanging until the slow-timeout ([#2007](https://github.com/ScriptedAlchemy/tracedecay/issues/2007)) ([d0bad63](https://github.com/ScriptedAlchemy/tracedecay/commit/d0bad630ab1a9e6e31518746883828b8b479a584)), closes [#2005](https://github.com/ScriptedAlchemy/tracedecay/issues/2005)
* **update:** request JSON from the post-update profile probe ([#2010](https://github.com/ScriptedAlchemy/tracedecay/issues/2010)) ([0438ed9](https://github.com/ScriptedAlchemy/tracedecay/commit/0438ed9a03cbeac772b48943b664108d20c58d35))

## [1.0.0-beta.52](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.51...v1.0.0-beta.52) (2026-09-25)


### Bug Fixes

* **code-index:** key watcher ingress by the product root identity ([#1994](https://github.com/ScriptedAlchemy/tracedecay/issues/1994)) ([76bddad](https://github.com/ScriptedAlchemy/tracedecay/commit/76bddad5103d95b5d663a46f3ecd9284e10444f7))
* **code-index:** resolve TypeScript cross-file imports ([#1998](https://github.com/ScriptedAlchemy/tracedecay/issues/1998)) ([293e283](https://github.com/ScriptedAlchemy/tracedecay/commit/293e2838027a60b5a293f3d3947712f1c00ad2bb)), closes [#1975](https://github.com/ScriptedAlchemy/tracedecay/issues/1975)
* **context:** make lexical anchors must-have evidence ([#1999](https://github.com/ScriptedAlchemy/tracedecay/issues/1999)) ([b874719](https://github.com/ScriptedAlchemy/tracedecay/commit/b874719fd0be90c10ae7153aaf85844867de0c91))
* held-capability quarantine and canonical root identity routing ([#2002](https://github.com/ScriptedAlchemy/tracedecay/issues/2002)) ([0933cce](https://github.com/ScriptedAlchemy/tracedecay/commit/0933ccea88c5d1ae0ed39c35d49d25e011b30973))
* **lint:** unpin workspace-versioned path deps and clear clippy errors ([#1995](https://github.com/ScriptedAlchemy/tracedecay/issues/1995)) ([8b1213e](https://github.com/ScriptedAlchemy/tracedecay/commit/8b1213e4c75495267451f193bb3e9e0a0acf2cee))
* **release:** accept master-dispatched attestation digests ([#2003](https://github.com/ScriptedAlchemy/tracedecay/issues/2003)) ([a887e08](https://github.com/ScriptedAlchemy/tracedecay/commit/a887e08a96f6a36deb7b9244a422cb877390fd3a))


### Performance Improvements

* **ci:** balance macOS groups by measured partition cost ([#2004](https://github.com/ScriptedAlchemy/tracedecay/issues/2004)) ([9f341bf](https://github.com/ScriptedAlchemy/tracedecay/commit/9f341bf29a6f1fd45e898fa823da92f7f17ebbc1))
* **ci:** partition Windows tests and regroup macOS by resolution ([#1989](https://github.com/ScriptedAlchemy/tracedecay/issues/1989)) ([b050ee8](https://github.com/ScriptedAlchemy/tracedecay/commit/b050ee8abd71d4a3a4163f956b5fadb546d1b7b9))
* unblock 772-file restart receipt (THP, n-gram, plan merge) ([#2006](https://github.com/ScriptedAlchemy/tracedecay/issues/2006)) ([fdec3c9](https://github.com/ScriptedAlchemy/tracedecay/commit/fdec3c9fb5cf295a6ecaecf1d888a449a7863286))

## [1.0.0-beta.51](https://github.com/ScriptedAlchemy/tracedecay/compare/v1.0.0-beta.50...v1.0.0-beta.51) (2026-09-25)


### Bug Fixes

* **doctor:** name missing analyzers; stop Hermes float-identity refusals ([#1992](https://github.com/ScriptedAlchemy/tracedecay/issues/1992)) ([10e5560](https://github.com/ScriptedAlchemy/tracedecay/commit/10e556037c51e1c75b657ccd6f728f80c2f65e94))
* fresh init leaves the tree clean and TypeScript diagnostics have a producer ([#1991](https://github.com/ScriptedAlchemy/tracedecay/issues/1991)) ([bec5c1f](https://github.com/ScriptedAlchemy/tracedecay/commit/bec5c1fca25807e327ee16431343d9968daf0774)), closes [#1986](https://github.com/ScriptedAlchemy/tracedecay/issues/1986)
* **mcp:** answer project-less serve initialize with a typed state ([#1987](https://github.com/ScriptedAlchemy/tracedecay/issues/1987)) ([c9e0328](https://github.com/ScriptedAlchemy/tracedecay/commit/c9e03289af5e4f79a7cc2e8306031dea771e0717))
* one-command upgrade journey for stale hosts, daemon lease, and refused stores ([#1996](https://github.com/ScriptedAlchemy/tracedecay/issues/1996)) ([a2e6ec0](https://github.com/ScriptedAlchemy/tracedecay/commit/a2e6ec097150a09aa037ac1836586d7a3a1c9f73)), closes [#1982](https://github.com/ScriptedAlchemy/tracedecay/issues/1982)
* self-heal a corrupt code-index publication and bound the daemon log ([#1990](https://github.com/ScriptedAlchemy/tracedecay/issues/1990)) ([02acfed](https://github.com/ScriptedAlchemy/tracedecay/commit/02acfedb8225c578aad521658c6d25ca0c380a66)), closes [#1981](https://github.com/ScriptedAlchemy/tracedecay/issues/1981)

## [1.0.0-beta.50](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.50...v1.0.0-beta.50) (2026-09-25)


### ⚠ BREAKING CHANGES

* **sessions:** one summary authority for LCM reads
* **mcp:** serve graph and port reads through their daemon owner
* **sessions:** `TRACEDECAY_CURSOR_AGENT_BIN` and `TRACEDECAY_CODEX_BIN` no longer select the LCM summarizer executable; configure `lcm.summarizer_executables.v1` on the project layer instead.
* **sessions:** store message text once in lcm_raw_messages
* **cli:** drop the automation config scope flag
* **dashboard:** delete the Sigma graph renderer
* **automation:** refuse managed skill records without timestamps
* **retention:** stop collecting per-scope segment directories
* **fs:** refuse unsafe roots instead of healing old layouts
* **search-eval:** evaluate on the production lexical artifact
* **sessions:** prune settled cursor advance rows
* **automation:** one wire form for skips and skill proposals
* **fs:** unlock file leases before close; continue legacy removal
* **dashboard:** generated contracts only; docs and SDK
* **daemon:** collapse dual daemon, MCP and contract paths
* **hosts:** one install path; drop backups and old cleanup
* **storage:** delete legacy store formats and upgrade paths
* **code-index:** shrink index artifacts, share across worktrees

### Features

* **dashboard:** agents rings and timeline; fitted and matrix work views ([a757213](https://github.com/ScriptedAlchemy/tracedecay/commit/a7572132fe761531428b507cdf91939c23a674af))
* **dashboard:** agents topology reads per-node provider usage ([25167d6](https://github.com/ScriptedAlchemy/tracedecay/commit/25167d69de58db017fbf2f3bd38f299038dc5c3f))
* **dashboard:** brain registry as a measured point field ([0b84bab](https://github.com/ScriptedAlchemy/tracedecay/commit/0b84bab7b87090fd49cff34c5f449265d7ff2414))
* **dashboard:** code cortex as a relief field ([dcca5df](https://github.com/ScriptedAlchemy/tracedecay/commit/dcca5dfe0e9245a9b90728b320bf3e8066737f8a))
* **dashboard:** delivery lanes inbox and transit journey ([4ac9710](https://github.com/ScriptedAlchemy/tracedecay/commit/4ac9710d9cd873d732d04cf6cc295288a167818c))
* **dashboard:** explore agents and work renderers ([1df028f](https://github.com/ScriptedAlchemy/tracedecay/commit/1df028febcac77891351790fe5abce3eb31248ac))
* **dashboard:** explore three brain field renderers ([94b51f1](https://github.com/ScriptedAlchemy/tracedecay/commit/94b51f1c44988cdaa7ee1e2a9653218281636c69))
* **dashboard:** explore three cortex renderers ([e8e1191](https://github.com/ScriptedAlchemy/tracedecay/commit/e8e11918c0b921ce51d1958209a9eba24bc4ea2f))
* **dashboard:** explore three delivery renderers ([49b0bae](https://github.com/ScriptedAlchemy/tracedecay/commit/49b0baeb61ff231c1664a6e11340d374a29e0f03))
* **dashboard:** explore three knowledge renderers ([eb3726f](https://github.com/ScriptedAlchemy/tracedecay/commit/eb3726fc94bb2a958dc23935b2653768fa1eac8d))
* **dashboard:** explore three loom scene renderers ([73b66dd](https://github.com/ScriptedAlchemy/tracedecay/commit/73b66dd89cdccf3bf8eaa24d6db34c6550765982))
* **dashboard:** explore three trace renderers ([052849e](https://github.com/ScriptedAlchemy/tracedecay/commit/052849eeb487dfa39c6df3e979e24409d0e288e8))
* **dashboard:** knowledge facts as provenance cameras ([46d0132](https://github.com/ScriptedAlchemy/tracedecay/commit/46d0132ceccd623711ba14ecbc3989135da1b0e8))
* **dashboard:** loom branches from session parentage ([d89196b](https://github.com/ScriptedAlchemy/tracedecay/commit/d89196ba162d0d757c63412f29f772025f638065))
* **dashboard:** one luminous loom scene with density zoom ([6ab055c](https://github.com/ScriptedAlchemy/tracedecay/commit/6ab055c8b42ffe5e9e520379db2e157f8a43c5ea))
* **dashboard:** trace as a symbol anatomy plate ([ec7949c](https://github.com/ScriptedAlchemy/tracedecay/commit/ec7949ca909a9c433fe23f59dee9694de82ee1c8))
* **loom:** carry session parentage and edit timestamps on the wire ([9323d44](https://github.com/ScriptedAlchemy/tracedecay/commit/9323d44ba03314d9c70935f6cb204c411e7ed2d0))
* **sessions:** record edit times and tool-use ids on the wire ([8806c07](https://github.com/ScriptedAlchemy/tracedecay/commit/8806c07657e1425fdf90c8aada674f00d65a63b0))


### Bug Fixes

* **automation:** refuse managed skill records without timestamps ([fac6223](https://github.com/ScriptedAlchemy/tracedecay/commit/fac62231df31fce19413527a45b23835ae8dd0d9))
* **automation:** report invalid skill records as one config error ([ef5fe39](https://github.com/ScriptedAlchemy/tracedecay/commit/ef5fe39156db49ff46d6908be75e875c912b29d1))
* **bench:** clean hosts after late census failures ([cee5b99](https://github.com/ScriptedAlchemy/tracedecay/commit/cee5b99f3ea2bc90e7ea748fa80ca1679e11faeb))
* **bench:** count portable process groups exactly ([76a458c](https://github.com/ScriptedAlchemy/tracedecay/commit/76a458c9135b69beae485938307eb95ade332253))
* **bench:** count portable process groups exactly ([1fc5abd](https://github.com/ScriptedAlchemy/tracedecay/commit/1fc5abdd98b749ce81aeed772b996e6015e4be71))
* **code-index:** scope receiver-call revision to Rust extraction ([859df31](https://github.com/ScriptedAlchemy/tracedecay/commit/859df31713c4bc8b5867e3d02510716ba92fc96e))
* **contracts:** page callees at the lane budget; probe per-op pages ([74146ce](https://github.com/ScriptedAlchemy/tracedecay/commit/74146ce69270dca989acac6c001f5a7b6ed6e7e4))
* **daemon:** await retryable cold-root admission ([#1962](https://github.com/ScriptedAlchemy/tracedecay/issues/1962)) ([7130b6f](https://github.com/ScriptedAlchemy/tracedecay/commit/7130b6fd124f9b1d7e4432708ec36ca5e8e88927))
* **daemon:** close released store runtimes at shutdown ([6dd079b](https://github.com/ScriptedAlchemy/tracedecay/commit/6dd079b370a66ede845e1dbecb04254d77592ae1))
* **daemon:** keep live operation streams across composition shutdown ([c761af6](https://github.com/ScriptedAlchemy/tracedecay/commit/c761af61dbdeefd709bc55de8483611e52586247))
* **daemon:** release profile and scout store leases at shutdown ([dbb14c6](https://github.com/ScriptedAlchemy/tracedecay/commit/dbb14c68123872af7c7fded0de0cde3172412dc2))
* **daemon:** unify Windows project root identity ([#1969](https://github.com/ScriptedAlchemy/tracedecay/issues/1969)) ([ca4ebd1](https://github.com/ScriptedAlchemy/tracedecay/commit/ca4ebd1a45615abfe8fb494c871f3608a6fd5b95))
* **dashboard:** 44px targets and 320px reflow on canvas workspaces ([127c7f2](https://github.com/ScriptedAlchemy/tracedecay/commit/127c7f2c2d48eb3675946d6edf741b046584c84a))
* **dashboard:** a camera frame with withheld facts comes first ([35c35a8](https://github.com/ScriptedAlchemy/tracedecay/commit/35c35a8dce6d16e06b19a2eb3d8b2305c4a42ca1))
* **dashboard:** contain the Brain field at 320 ([6e74ffe](https://github.com/ScriptedAlchemy/tracedecay/commit/6e74ffe56679bec3f092e56977f9445cb7be904f))
* **dashboard:** Delivery hint strip no longer covers the last lane ([89dd8d1](https://github.com/ScriptedAlchemy/tracedecay/commit/89dd8d1ffc5bef9cc9ddaef1128f0bc276a35e5a))
* **dashboard:** draw a withheld fact and count only undrawn ones ([a761c4c](https://github.com/ScriptedAlchemy/tracedecay/commit/a761c4c4c410a10801ec1972c2224b01505ee746))
* **dashboard:** draw kinds from a fixed cool ordinal ramp ([e5a1f00](https://github.com/ScriptedAlchemy/tracedecay/commit/e5a1f0037862b9adbf56f7d6d5bfd5a2f33a9dee))
* **dashboard:** fit the cortex camera once, not from k = 1 ([9712d72](https://github.com/ScriptedAlchemy/tracedecay/commit/9712d721d537a8033021326c273b6b09fc22b62f))
* **dashboard:** give observatory titles and lane select 44px targets ([8ded446](https://github.com/ScriptedAlchemy/tracedecay/commit/8ded446eb8f921d7b01be507d461dfa5f9882592))
* **dashboard:** give workflows panel radii and subtle hairlines ([633844c](https://github.com/ScriptedAlchemy/tracedecay/commit/633844c538f85eb97dc5be16102c566f2c79e388))
* **dashboard:** keep night ink inside the optical window in light ([4f9ee93](https://github.com/ScriptedAlchemy/tracedecay/commit/4f9ee936af8d1fb1823586696ae23f53e2d4d051))
* **dashboard:** legend sentences in Plex Sans, values in Mono ([2ff3548](https://github.com/ScriptedAlchemy/tracedecay/commit/2ff3548e1e805ebdecf15be3a0677a04cad32e08))
* **dashboard:** night ink for the cortex HUD in light ([aef4760](https://github.com/ScriptedAlchemy/tracedecay/commit/aef476099976046262402bfff911416750c7a933))
* **dashboard:** one hover, selection and grade language on canvases ([3e700a3](https://github.com/ScriptedAlchemy/tracedecay/commit/3e700a37af4f09c35efaab66b01667a303fba9a9))
* **dashboard:** one Loom tab stop with an arrow-key event walk ([bfc5855](https://github.com/ScriptedAlchemy/tracedecay/commit/bfc58555b31815cb8eb957656a72aa4736a3c544))
* **dashboard:** reflow Loom's zoom and tail controls at 320 ([338ffb7](https://github.com/ScriptedAlchemy/tracedecay/commit/338ffb798957eb4f642d09372fb1b93ee8fb3571))
* **dashboard:** register the scatter series the memory projection draws ([e553287](https://github.com/ScriptedAlchemy/tracedecay/commit/e553287424d16b0135ece525d8aad3453476c6e8))
* **dashboard:** restore agents and cortex files swept into 0b84bab7b8 ([cf77177](https://github.com/ScriptedAlchemy/tracedecay/commit/cf771775f9ce346b02aaac7854b2054615e2605d))
* **dashboard:** restore the cortex relief field reverted by ee7a83f146 ([933858a](https://github.com/ScriptedAlchemy/tracedecay/commit/933858af6a2aedffd2dffd787e34b67892afda6e))
* **dashboard:** set shell and owned workspaces on 14px body type ([2bb6411](https://github.com/ScriptedAlchemy/tracedecay/commit/2bb6411d6ed5f76ae92e1d7792f34e38cbc4a4c3))
* **dashboard:** size loom tick pitch to its label ([fbafa57](https://github.com/ScriptedAlchemy/tracedecay/commit/fbafa57f0887ecd68b002753c55eac1d28d79742))
* **dashboard:** stack the shell register below sm ([c74a0c2](https://github.com/ScriptedAlchemy/tracedecay/commit/c74a0c2e8ad503df5ba46040be2440ee8273c02b))
* **dashboard:** Work relation kinds ride end markers, not dashes ([1fbc75b](https://github.com/ScriptedAlchemy/tracedecay/commit/1fbc75b687aaa7c675175f71b1564d21cec9065d))
* **extraction:** keep BASIC underscore names, adjacent C docstrings ([a2d66e7](https://github.com/ScriptedAlchemy/tracedecay/commit/a2d66e738510294d0dc38708eaa91f256bd54fa0))
* **fs:** unlock file leases before close; continue legacy removal ([0c1e2d1](https://github.com/ScriptedAlchemy/tracedecay/commit/0c1e2d154797d7ac140a5265b568c55b7a14d7bb))
* **global-db:** type authority schema drift as a reset refusal ([e1182fd](https://github.com/ScriptedAlchemy/tracedecay/commit/e1182fd5cef1c779a995f9d402d44fa70a0b788a))
* **graph:** disclose incomplete Rust method caller coverage ([4c556ba](https://github.com/ScriptedAlchemy/tracedecay/commit/4c556ba3c0f239b3ef1611b0cff83818e6259f8c))
* **graph:** report partial callers for unresolved receivers ([6d0329f](https://github.com/ScriptedAlchemy/tracedecay/commit/6d0329fe4f5f58bd9e2a43ae4c813a6a9df0da8a))
* **graph:** retain parser member identity across Rust call trivia ([a194558](https://github.com/ScriptedAlchemy/tracedecay/commit/a194558d53cd8795e57e659c822f9aed1b6994ad))
* **graph:** suppress proved call sites from caller omissions ([ce9c043](https://github.com/ScriptedAlchemy/tracedecay/commit/ce9c0431e83541daefc4d24d2a2fa7006a9d715f))
* **hosts:** activate Gemini's context-MCP component set ([#1977](https://github.com/ScriptedAlchemy/tracedecay/issues/1977)) ([05e0d1e](https://github.com/ScriptedAlchemy/tracedecay/commit/05e0d1e8e220ac90bfa85aa79e13af8a4ac88c90))
* **hosts:** edit Codex config.toml in place, keep operator bytes ([0b9171f](https://github.com/ScriptedAlchemy/tracedecay/commit/0b9171fdd4f8044b32bb04e496c023d49689998f))
* **hosts:** edit JSON host configs in place, keep operator bytes ([b3b4229](https://github.com/ScriptedAlchemy/tracedecay/commit/b3b42294452ef28c10fc45139c33fd819c74c937))
* **hosts:** reinstall a stale same-version Claude plugin cache ([#1976](https://github.com/ScriptedAlchemy/tracedecay/issues/1976)) ([ca0017d](https://github.com/ScriptedAlchemy/tracedecay/commit/ca0017d0e992d1982569702bd5d44b4fdc2b014b))
* **hosts:** unlock abandoned host config locks explicitly ([759c5a3](https://github.com/ScriptedAlchemy/tracedecay/commit/759c5a340d6d6dc64580cc8d43282b362bdf0ca2))
* **install:** match release assets without a SIGPIPE-prone pipe ([3c88d55](https://github.com/ScriptedAlchemy/tracedecay/commit/3c88d55c97812e655210c976f137ed226a4e8d87))
* **install:** match release assets without a SIGPIPE-prone pipe ([51add02](https://github.com/ScriptedAlchemy/tracedecay/commit/51add02e9ecd6efca4a9a4a7b5e238eec471a5eb))
* **lint:** box oversized results and clear workspace clippy denials ([7b85689](https://github.com/ScriptedAlchemy/tracedecay/commit/7b85689d8cb50509a62a618447b46afad8fafe1a))
* **mcp:** answer ping on stateless rmcp connections ([aff170d](https://github.com/ScriptedAlchemy/tracedecay/commit/aff170dc588717c7bcf959364edf63e10404d0fc))
* **mcp:** carry typed tool problems as MCP structured content ([b81a3bd](https://github.com/ScriptedAlchemy/tracedecay/commit/b81a3bd70a913b7c539573a4f1175b28a2dff7c7))
* **mcp:** drop notifications after a refused rmcp initialize ([d043d74](https://github.com/ScriptedAlchemy/tracedecay/commit/d043d740f3074c9ef5f0f508d30c2b0d01431cd3))
* **mcp:** treat params emptied by lifted _meta as absent ([9b18616](https://github.com/ScriptedAlchemy/tracedecay/commit/9b18616d79053728d24f7f6dcf39ec52f0c94277))
* **runtime:** page true relation counts and share tool trailers ([b0a219b](https://github.com/ScriptedAlchemy/tracedecay/commit/b0a219baae95cb04c0c10e5b03ef169be787d1ea))
* **sessions:** anchor summaries built from summaries ([1c4410d](https://github.com/ScriptedAlchemy/tracedecay/commit/1c4410d5924afa53f1c32e3c126f41235c453d63))
* **sessions:** resolve summarizer binaries only through configuration ([b418065](https://github.com/ScriptedAlchemy/tracedecay/commit/b4180653f4613895f88b53ddbb00c829ca29a202))
* **test:** gate the shell summarizer fixtures to Unix ([a72d799](https://github.com/ScriptedAlchemy/tracedecay/commit/a72d7992e5f0034b2e304035a451386d62f2c674))
* **test:** gate the systemd socket snapshot test to Unix ([d36d4f2](https://github.com/ScriptedAlchemy/tracedecay/commit/d36d4f246bfcf7a4549bb329c1eb6b378b157afd))
* **test:** isolate response-handle fixture profile ([#1965](https://github.com/ScriptedAlchemy/tracedecay/issues/1965)) ([338773e](https://github.com/ScriptedAlchemy/tracedecay/commit/338773ef9df97e3934d1d759c9ad8b6c0efb395f))
* **test:** mount the host CLI fixture provisioner on Windows ([423f7c9](https://github.com/ScriptedAlchemy/tracedecay/commit/423f7c9d0e225b8f3853fa8d6c46eb7a32f33e6e))
* **test:** release production fixture leases ([#1966](https://github.com/ScriptedAlchemy/tracedecay/issues/1966)) ([9dffa1a](https://github.com/ScriptedAlchemy/tracedecay/commit/9dffa1a16f339b221eaa551648425bf2e6cbe7f2))
* **windows:** compare admitted roots in their published spelling ([434f18d](https://github.com/ScriptedAlchemy/tracedecay/commit/434f18d8498bbfb469201db2edff2aea97a7c822))
* **windows:** honor held handles in file lifecycle checks ([145ca13](https://github.com/ScriptedAlchemy/tracedecay/commit/145ca1341630d638fd20ccbf7ade73b24a3a0789))
* **windows:** look up transcript checkpoints by identity key ([4e3da64](https://github.com/ScriptedAlchemy/tracedecay/commit/4e3da64702b6914636dc7a2de3a2d2f56bbfa1c9))
* **windows:** recover scope retention and long private archives ([#1958](https://github.com/ScriptedAlchemy/tracedecay/issues/1958)) ([348d940](https://github.com/ScriptedAlchemy/tracedecay/commit/348d940b94e0ee298e5e4dd53a3d28b7f418a514))
* **windows:** recover scope retention and long private archives ([#1958](https://github.com/ScriptedAlchemy/tracedecay/issues/1958)) ([7db00b0](https://github.com/ScriptedAlchemy/tracedecay/commit/7db00b06e080bcbe9b4ff3eb18a25ab10eaa9b0e))


### Performance Improvements

* **code-index:** shrink index artifacts, share across worktrees ([a7b08f2](https://github.com/ScriptedAlchemy/tracedecay/commit/a7b08f2032abce63884a4129a2b60aaabe6c88c5))
* **rusqlite:** retire external-source history incrementally ([65fce46](https://github.com/ScriptedAlchemy/tracedecay/commit/65fce46352fba03e96415db418725bc027503db7))
* **sessions:** one summary authority for LCM reads ([39523e5](https://github.com/ScriptedAlchemy/tracedecay/commit/39523e5553cedd0bdc2b513c51ba0dcae7ac58ea))
* **sessions:** prune settled cursor advance rows ([364feb8](https://github.com/ScriptedAlchemy/tracedecay/commit/364feb8e1cd3029149b7f793751c27843fe8e36d))
* **sessions:** store message text once in lcm_raw_messages ([bee48b9](https://github.com/ScriptedAlchemy/tracedecay/commit/bee48b916456993b2c97afa27eba8dcd851902d1))


### Code Refactoring

* **automation:** one wire form for skips and skill proposals ([807fac2](https://github.com/ScriptedAlchemy/tracedecay/commit/807fac208b9c3c1460b04a9ee521358540f30441))
* **cli:** drop the automation config scope flag ([6688478](https://github.com/ScriptedAlchemy/tracedecay/commit/668847844b9e27b448505e17bf7f84557cb6cfe1))
* **daemon:** collapse dual daemon, MCP and contract paths ([de31b69](https://github.com/ScriptedAlchemy/tracedecay/commit/de31b6935fe3b8b47b144cca869e6cfb55346c30))
* **dashboard:** delete the Sigma graph renderer ([1e91ac5](https://github.com/ScriptedAlchemy/tracedecay/commit/1e91ac57b388041a510f7887a3cd3e58baf88354))
* **dashboard:** generated contracts only; docs and SDK ([e489a10](https://github.com/ScriptedAlchemy/tracedecay/commit/e489a10badbede5407ebe966f148928621da666f))
* **fs:** refuse unsafe roots instead of healing old layouts ([4b100b2](https://github.com/ScriptedAlchemy/tracedecay/commit/4b100b2fec87782f92fcc7c804e7feb618c4c130))
* **hosts:** one install path; drop backups and old cleanup ([d69afda](https://github.com/ScriptedAlchemy/tracedecay/commit/d69afda0c2317552e45c0e9ab75adf91ffd23644))
* **mcp:** serve graph and port reads through their daemon owner ([b0e807f](https://github.com/ScriptedAlchemy/tracedecay/commit/b0e807f118e29be1aebb80d6801e75b79a107833))
* **retention:** stop collecting per-scope segment directories ([067f3a6](https://github.com/ScriptedAlchemy/tracedecay/commit/067f3a60b5361185a6396aef12e212711776c17f))
* **search-eval:** evaluate on the production lexical artifact ([671f746](https://github.com/ScriptedAlchemy/tracedecay/commit/671f746f2e34cedc01b8e31ac332daa473988e30))
* **storage:** delete legacy store formats and upgrade paths ([713e496](https://github.com/ScriptedAlchemy/tracedecay/commit/713e496559dc489d50b35d9f3b0e5ceb65a2e8ea))

## [0.1.0-beta.50](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.49...v0.1.0-beta.50) (2026-09-22)


### Performance Improvements

* **dist:** remove redundant acceptance rebuilds ([151122a](https://github.com/ScriptedAlchemy/tracedecay/commit/151122a20cffc31a5a768d0aad7fade9a69260ac))

## [0.1.0-beta.49](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.48...v0.1.0-beta.49) (2026-09-22)


### Bug Fixes

* **deps:** pin find-msvc-tools 0.1.12 for Windows cc ([09fdd74](https://github.com/ScriptedAlchemy/tracedecay/commit/09fdd74279d7b4f62ae2db29bc627ea72a0b065f))
* **deps:** pin find-msvc-tools 0.1.12 for Windows release builds ([9f90cb3](https://github.com/ScriptedAlchemy/tracedecay/commit/9f90cb37cdbb80e48a9dcb9cb8ecf77b5975c550))
* **sdk:** sync AuthorizedScopeSet description link ([1955e56](https://github.com/ScriptedAlchemy/tracedecay/commit/1955e5691e1066b82c12922aed2068cfdc6abdb0))
* **sdk:** sync AuthorizedScopeSet description link ([aca8add](https://github.com/ScriptedAlchemy/tracedecay/commit/aca8add400398bf9a54334c354cca07fa688ddc4))

## [0.1.0-beta.48](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.47...v0.1.0-beta.48) (2026-09-21)


### Bug Fixes

* **automation:** drop the needless borrow on the search check ([1df55d9](https://github.com/ScriptedAlchemy/tracedecay/commit/1df55d9ac1a9ed5e64d2a979a5e1222065d52da0))
* clear clippy and rustfmt failures across the merged batch ([debc48c](https://github.com/ScriptedAlchemy/tracedecay/commit/debc48cee8109d876b43c75396eba8fc39c18aca))
* clear the deterministic master CI failures ([094f5b4](https://github.com/ScriptedAlchemy/tracedecay/commit/094f5b44e0438522c2eb14e17397f72b587f4956))
* clear the deterministic master CI failures ([eeb1ec1](https://github.com/ScriptedAlchemy/tracedecay/commit/eeb1ec1d1c4f0c658292f5340660e1302f9ff481))
* clear the gates CI does not run ([d27c76a](https://github.com/ScriptedAlchemy/tracedecay/commit/d27c76a1cf9543476474fa0187ab4656019ee098))
* **cli:** broker init through a connectable daemon socket ([2af65b1](https://github.com/ScriptedAlchemy/tracedecay/commit/2af65b1461168cf7564b221626a02523ad05436f))
* **cli:** broker init through a connectable daemon socket ([9dfacab](https://github.com/ScriptedAlchemy/tracedecay/commit/9dfacabdebb06c930fc18d87e84b0c009c8e02ce))
* **clippy:** scope too_many_lines expectations to non-hotpath builds ([47cc46b](https://github.com/ScriptedAlchemy/tracedecay/commit/47cc46b7d12d203dda65844d34620af4d755c116))
* **cli:** probe the daemon for init on every platform ([8225446](https://github.com/ScriptedAlchemy/tracedecay/commit/8225446d70581f89183b8926f7d04fb946caef3b))
* **cli:** succeed when install finds no agent yet ([172dbff](https://github.com/ScriptedAlchemy/tracedecay/commit/172dbff709079a6354d41ffbd7af13bc690cc497))
* **code-index-runtime:** keep the index lock file one type ([9ded6cd](https://github.com/ScriptedAlchemy/tracedecay/commit/9ded6cd762d4b4058c6041897322d8d575c0fee5))
* **code-index:** bind a seat's source proof under the scheduler lock ([e49f1ae](https://github.com/ScriptedAlchemy/tracedecay/commit/e49f1ae4d67ab02d10805e28297171818a8311b3))
* **code-index:** hold the head-open claim across the clone copy ([cacf79a](https://github.com/ScriptedAlchemy/tracedecay/commit/cacf79a8d2e31620021c0d294e1a4fdb431fbc27))
* **code-index:** hold the head-open claim across the clone successor copy ([83d9a3c](https://github.com/ScriptedAlchemy/tracedecay/commit/83d9a3cc02bbe962ce73d95ac5399cf430974bd9))
* **code-index:** keep a terminal park reason in dashboard progress ([52b3772](https://github.com/ScriptedAlchemy/tracedecay/commit/52b3772241598e73424b031469b45eebe1e133cc))
* **code-index:** keep clone copy off the freshness receipt ([76c58af](https://github.com/ScriptedAlchemy/tracedecay/commit/76c58af7e25dde6daa330bab74af5ee281d98c61))
* **code-index:** keep sealed generation when proof expires ([c6aadcb](https://github.com/ScriptedAlchemy/tracedecay/commit/c6aadcb57790482fb3e76a19c73265359e8fd197))
* **code-index:** keep the park reason in progress; fence the load-sensitive scheduler tests ([c7e9b75](https://github.com/ScriptedAlchemy/tracedecay/commit/c7e9b756acd800a51afb7b777ab4fd05d620eacd))
* **code-index:** keep the reader charge on both publication tails ([09ef75e](https://github.com/ScriptedAlchemy/tracedecay/commit/09ef75ecae5fd96105e6129c4942fb73c392e827))
* **code-index:** keep the reader charge on both publication tails ([a4318a6](https://github.com/ScriptedAlchemy/tracedecay/commit/a4318a6da9aaddb5ff633c18afdce6281199e088))
* **code-index:** let a retired clone staging discard converge ([024364a](https://github.com/ScriptedAlchemy/tracedecay/commit/024364a1f112f0d84970e0444d9895efcc36bb10))
* **code-index:** refuse a sealed generation the checkout moved past ([c1633dd](https://github.com/ScriptedAlchemy/tracedecay/commit/c1633dd96bb0f70d89d5a33cc64c3d5c35d71dfa))
* **code-index:** seat text through retryable graph activation ([a82ad6c](https://github.com/ScriptedAlchemy/tracedecay/commit/a82ad6c300e22d3c8c87d1de6f83e24bd63a6950))
* **code-index:** stop continuation receipts looking like probe wakes ([3510cf7](https://github.com/ScriptedAlchemy/tracedecay/commit/3510cf76e149cfdc6357699f9b3e765dadfab45e))
* **code-index:** stop searches waking a proven seat for clone work ([b58ca33](https://github.com/ScriptedAlchemy/tracedecay/commit/b58ca3366a5a7cfdf6dc83cb1777cc9ca6b0ce98))
* **code-index:** stop searches waking a proven seat for clone work ([48fc925](https://github.com/ScriptedAlchemy/tracedecay/commit/48fc9257b920bb013a26249914bec0ade8e8ca44))
* **config:** resolve a registered setting to its registry default ([4f67e44](https://github.com/ScriptedAlchemy/tracedecay/commit/4f67e44514594a3f26081101df707f5bfb670085))
* **daemon:** fix three lib tests that fail under suite load ([61e8534](https://github.com/ScriptedAlchemy/tracedecay/commit/61e8534261424a3a8e16e3a80c6beee34472f91e))
* **daemon:** keep a published owner ahead of a recorded failure ([e3860bf](https://github.com/ScriptedAlchemy/tracedecay/commit/e3860bf9c199177a3e4bd2f53e3edfaa6b23001a))
* **daemon:** pin the composed transcript home in test-transport builds ([36be57a](https://github.com/ScriptedAlchemy/tracedecay/commit/36be57afcfebd9f90185ac7a5fb1767bda7d85d5))
* **daemon:** pin the composed transcript home in test-transport builds ([83d9c11](https://github.com/ScriptedAlchemy/tracedecay/commit/83d9c11ec3f6044790b54d6b46fbfd10169ef375))
* **daemon:** start open publication bound at claim ([a3c37a4](https://github.com/ScriptedAlchemy/tracedecay/commit/a3c37a475704d4ef4c84be14391348e32e14ee60))
* **dist:** match the test-API probe refusal by error code ([ac649b3](https://github.com/ScriptedAlchemy/tracedecay/commit/ac649b36b5f25ac7bb7c9ea8315a701a5c56c928))
* **dist:** pass the generator commit to the packaged host bundle calls ([70517b8](https://github.com/ScriptedAlchemy/tracedecay/commit/70517b833785191ca9e0ae9df24056535876be8a))
* **dist:** retry the packaged MCP suite before failing the battery ([50c359f](https://github.com/ScriptedAlchemy/tracedecay/commit/50c359f68ca32e7dc34ed8ac2488040859256845))
* **dist:** run the packaged MCP suite from an untouched snapshot ([a496f5c](https://github.com/ScriptedAlchemy/tracedecay/commit/a496f5cc9a13b8b66236917715bfb0855868ebf6))
* **dist:** run the packaged MCP suite from the staged snapshot ([f727c9c](https://github.com/ScriptedAlchemy/tracedecay/commit/f727c9ca09b362da40dab4945210af4a9fc77d47))
* **dist:** seed the consumer crates with the workspace lockfile ([5d3b849](https://github.com/ScriptedAlchemy/tracedecay/commit/5d3b849aee55dd57ad5adb00a0b4644929c9950a))
* **dist:** stage package assets onto a cleared destination ([1d7dee1](https://github.com/ScriptedAlchemy/tracedecay/commit/1d7dee1a68c5e339f1aa2a12e7de68112850c3c9))
* **doctor:** check every managed-skill prompt index a host writes ([4024326](https://github.com/ScriptedAlchemy/tracedecay/commit/4024326752771f0a958c9472229f9a7a91884660))
* **doctor:** check every managed-skill prompt index a host writes ([031920f](https://github.com/ScriptedAlchemy/tracedecay/commit/031920f2598d11d0dc3b6d33b6201e264966bf67))
* **global-db:** page rebuild overlap reconciliation ([e7c3124](https://github.com/ScriptedAlchemy/tracedecay/commit/e7c312474f1b3d9339cf1625fa8a90ed9ba63aa6))
* **graph-publication:** bound begin by wall clock, not one attempt ([2283a44](https://github.com/ScriptedAlchemy/tracedecay/commit/2283a446b5762aff76609229e2469699b074b38c))
* **graph-publication:** surface a failed reader instead of deferring ([ba62697](https://github.com/ScriptedAlchemy/tracedecay/commit/ba62697f0d2ae946e5273341688c949a007cb2ec))
* **graph-publication:** surface a failed reader instead of deferring ([54d8c91](https://github.com/ScriptedAlchemy/tracedecay/commit/54d8c9134d8f0a00c97086082dd9c32d5279938e))
* **graph-query:** answer file neighbors for an unpublished path ([f0994a9](https://github.com/ScriptedAlchemy/tracedecay/commit/f0994a9cf997fefdb46f6b271b879d2180a9cfdc))
* **hotpath-guard:** drop the leaf backend feature selector ([5234ef1](https://github.com/ScriptedAlchemy/tracedecay/commit/5234ef1704a086d857404d15a54790f8efa6a5d4))
* **hotpath-guard:** drop the leaf backend feature selector ([8372962](https://github.com/ScriptedAlchemy/tracedecay/commit/8372962aaf7f690bfd9375d74eb3e31d2fa2d216))
* **install:** make the documented install path deliver the current release ([064f425](https://github.com/ScriptedAlchemy/tracedecay/commit/064f425ad4147cf67ba276220e096133b8dfc0b9))
* **install:** resolve prerelease assets and tags ([82dfcf4](https://github.com/ScriptedAlchemy/tracedecay/commit/82dfcf4bcd670b977e121accee4bd1e8fecd7aea))
* **install:** skip incomplete prereleases in default path ([ab677fe](https://github.com/ScriptedAlchemy/tracedecay/commit/ab677feaa63ca6e708dac2f77d530b5c2b3815e3))
* keep hotpath-instrumented values one type across feature sets ([efabbb3](https://github.com/ScriptedAlchemy/tracedecay/commit/efabbb3e502e2be027f41fd65674d5bc3d7589b5))
* **kiro:** report repairable while a retired artifact remains ([df4e286](https://github.com/ScriptedAlchemy/tracedecay/commit/df4e28605c0e517ed9fb7aa13ad601e5a2b98825))
* **kiro:** sweep retired artifacts on install, not only uninstall ([1c391fc](https://github.com/ScriptedAlchemy/tracedecay/commit/1c391fc2df7c26bc20dfdd024c0ba618bf8f27ac))
* **mcp-catalog:** bind memory schema closure to 'static operations ([2071daf](https://github.com/ScriptedAlchemy/tracedecay/commit/2071daff7119da9df8aa9bb2860576261672616a))
* **mcp:** keep cancel registration until dispatch settles ([dfe6c7d](https://github.com/ScriptedAlchemy/tracedecay/commit/dfe6c7de23d45eb0a746ba779d688ddccfde64de))
* **mcp:** keep grep lexical when enrichment refuses ([13d89e0](https://github.com/ScriptedAlchemy/tracedecay/commit/13d89e04f038f6adbb209c3f4162fe5d925c93fc))
* **mcp:** keep grep lexical when graph enrichment refuses ([ba45baa](https://github.com/ScriptedAlchemy/tracedecay/commit/ba45baa54681115b21d6c9a6cd2948c48fc10c55))
* **mcp:** keep the stdio transport halves one type ([e3caf72](https://github.com/ScriptedAlchemy/tracedecay/commit/e3caf7209a17f425bacb2be7edb1e7ad9b3d80c2))
* **mcp:** return ServerConfig from the rmcp handler ([152f268](https://github.com/ScriptedAlchemy/tracedecay/commit/152f268044f6c6c8e29145fd9b615ae9e9034a6e))
* **mcp:** scope tool dispatch to the pinned transcript home ([cb3111d](https://github.com/ScriptedAlchemy/tracedecay/commit/cb3111d47049afb43ef8c480f5bb4aa4a5190456))
* **mcp:** scope tool dispatch to the pinned transcript home ([0148783](https://github.com/ScriptedAlchemy/tracedecay/commit/0148783b6871a47f3520c889a2b035b0cf97161b))
* **mcp:** use rmcp ServerConfig, the alias ServerInfo is deprecated ([08b5860](https://github.com/ScriptedAlchemy/tracedecay/commit/08b5860fa5a0069e50523654f3a8a71acda1e84f))
* **mcp:** use rmcp ServerConfig, the alias ServerInfo is deprecated ([e09bd69](https://github.com/ScriptedAlchemy/tracedecay/commit/e09bd694fe46fecef220ce4b4dc0b7c4bff1ffa8))
* **perf-gate:** measure indexing through the daemon, not the request ([21977c3](https://github.com/ScriptedAlchemy/tracedecay/commit/21977c3feafce30e46ff67494a84f6ce3f2c3f72))
* **perf-gate:** measure indexing through the daemon, not the request ([b5aa4f3](https://github.com/ScriptedAlchemy/tracedecay/commit/b5aa4f339473293db84cc2d8adfd1e1194a00f04))
* **query:** rank TaskSession on core fallback authority ([90f6448](https://github.com/ScriptedAlchemy/tracedecay/commit/90f6448bafccec222bf15f85cd867f8ba8981e67))
* **query:** rank TaskSession on the core fallback authority ([ee548c4](https://github.com/ScriptedAlchemy/tracedecay/commit/ee548c4032442b1da11dea9e4303f93a5aafed56))
* **query:** span the temporal range in TaskSession calibration ([df6bd75](https://github.com/ScriptedAlchemy/tracedecay/commit/df6bd75ada621e3ce2bdc6c10367c4981a91c4b4))
* **release:** keep the transitive feature check on the release path ([cc28eeb](https://github.com/ScriptedAlchemy/tracedecay/commit/cc28eeb53b2a6fd1d075ec301039b38b032eca08))
* **release:** publish install.sh with every prerelease ([8ca4241](https://github.com/ScriptedAlchemy/tracedecay/commit/8ca4241884ef230620994bb353c1e286479f08d3))
* **remote:** scope the node store's schema check to its tables ([e94513e](https://github.com/ScriptedAlchemy/tracedecay/commit/e94513ef61b6cdd3052f189791a55143cf4112f3))
* **remote:** scope the node store's schema check to its tables ([68b6e49](https://github.com/ScriptedAlchemy/tracedecay/commit/68b6e49fac39802d30c9bef78cf4d75abac03937))
* repair three doctor findings at their cause ([76f9c23](https://github.com/ScriptedAlchemy/tracedecay/commit/76f9c23e18fd3ae29cb3572ca1c5a1114822406a))
* require the daemon before init, in docs and on Windows ([1a6bdc6](https://github.com/ScriptedAlchemy/tracedecay/commit/1a6bdc647e8c564cefa275a6b15813afa86c0f06))
* restore the pinned corpus fixture and a transport test import ([42597b2](https://github.com/ScriptedAlchemy/tracedecay/commit/42597b2c6910d3fb44c10376de85b94a894063e1))
* **retention:** bound store locks by cancel and deadlines ([2b803ca](https://github.com/ScriptedAlchemy/tracedecay/commit/2b803caed912432023de85ace4bca085de9b2deb))
* **retention:** one contract for a missing scope root ([735bfbd](https://github.com/ScriptedAlchemy/tracedecay/commit/735bfbde8f090a5064ba928d0825373b82f7f162))
* **runtime-core:** tolerate a released snapshot dir during cleanup ([54800e5](https://github.com/ScriptedAlchemy/tracedecay/commit/54800e51aaefc5bc1ff9a8017606e2fff4ac998d))
* **runtime-core:** tolerate a released snapshot dir during cleanup ([9ebe9a7](https://github.com/ScriptedAlchemy/tracedecay/commit/9ebe9a7768fef53987359877b43ce87833e1d9e3))
* **sessions:** drop a no-op file-length conversion ([b243795](https://github.com/ScriptedAlchemy/tracedecay/commit/b243795a74631f2adc5d31f6007245fb86f653ad))
* **sessions:** drop the u64 identity conversion clippy rejects ([e130045](https://github.com/ScriptedAlchemy/tracedecay/commit/e1300458e4333902b37cd6772e9e5742e0ac885e))
* **sessions:** drop the u64 identity conversion clippy rejects ([17b1022](https://github.com/ScriptedAlchemy/tracedecay/commit/17b102208151832ec2a6ad142d317c9f7146483b))
* **sessions:** drop the u64 identity conversion clippy rejects ([cb730a9](https://github.com/ScriptedAlchemy/tracedecay/commit/cb730a980cf66f3334bab4df729c58b101d0e6ae))
* **sessions:** drop useless u64 conversion of file length ([d4ebe94](https://github.com/ScriptedAlchemy/tracedecay/commit/d4ebe949650f48eb619a8ba02f5a8e484339cfe4))
* **sessions:** keep one stalled source from blocking history ([0c46b24](https://github.com/ScriptedAlchemy/tracedecay/commit/0c46b24cd27145792a1fb9291a65607134d98fff))
* **sessions:** land the parked refresh cuts on master ([f1609c6](https://github.com/ScriptedAlchemy/tracedecay/commit/f1609c62d0f88ea1fb4504d8a2ead0fc604724b7))
* **sessions:** put the sweep hotpath label back on the async fn ([894a1f1](https://github.com/ScriptedAlchemy/tracedecay/commit/894a1f1c4aecd92e95599585f53feec72aee1410))
* **sessions:** wake temporal refresh from hook ingest ([993f5e3](https://github.com/ScriptedAlchemy/tracedecay/commit/993f5e3c9bce4cc2a03dc43ac0621f1f6ab85819))
* **skills:** converge the prompt index on every lifecycle pass ([f16b013](https://github.com/ScriptedAlchemy/tracedecay/commit/f16b013c39c7303fd9afec7f9e739ecd42188bff))
* **store:** release the Tokio worker while awaiting the writer ([97f67b5](https://github.com/ScriptedAlchemy/tracedecay/commit/97f67b5982950c2b279f2f56e35c7fb54182657c))
* **store:** release the Tokio worker while awaiting the writer ([b82a73e](https://github.com/ScriptedAlchemy/tracedecay/commit/b82a73e8bde618b152c477dcecdcadf2f405a957))
* **test:** one process env lock, and three load-sensitive daemon tests ([6071090](https://github.com/ScriptedAlchemy/tracedecay/commit/6071090972ee7b78cb482c79b6959db478fb3e42))
* **test:** pin every HOME writer to one process env lock ([54e3476](https://github.com/ScriptedAlchemy/tracedecay/commit/54e3476eb3fa2eadf32bbbc6c1316ac7ad814303))


### Performance Improvements

* **code-extraction:** borrow grammar kinds in clone tokens ([caa981b](https://github.com/ScriptedAlchemy/tracedecay/commit/caa981b9f624430731b220cf93810ed953a39524))
* **code-extraction:** borrow grammar kinds in clone tokens ([1c5a539](https://github.com/ScriptedAlchemy/tracedecay/commit/1c5a5393fa117f69cc751f2e9baf83420da0e248))
* **code-extraction:** carry the token-tree answer down the walk ([7b86674](https://github.com/ScriptedAlchemy/tracedecay/commit/7b86674849c3d2095c021c8954340508ef452f1e))
* **code-extraction:** cut whole-repository extraction by 37% ([0a7c52d](https://github.com/ScriptedAlchemy/tracedecay/commit/0a7c52d7d43e30e74c877979ee248c79cf703981))
* **code-extraction:** emit both clone streams in one walk ([f9809df](https://github.com/ScriptedAlchemy/tracedecay/commit/f9809df3b16ca06bae672fc4fed870d3c108c719))
* **code-extraction:** read each node's kind once per visit ([4f3b5e4](https://github.com/ScriptedAlchemy/tracedecay/commit/4f3b5e40c7bb44fc1689d412b92793f408f378a5))
* **code-extraction:** read the preserved-identifier field from the walk ([9d8bd65](https://github.com/ScriptedAlchemy/tracedecay/commit/9d8bd653e28128ff6092bf46dbd5735dc93108a3))
* **code-extraction:** walk a body once for rename normalization ([6ee0560](https://github.com/ScriptedAlchemy/tracedecay/commit/6ee05606e0f27803c24db7f0f3ea64ec071c502f))
* **code-index:** batch edges_among and drop neighbor hydration ([20a5de2](https://github.com/ScriptedAlchemy/tracedecay/commit/20a5de2a13adb79b207447e20093a733defd4392))
* **code-index:** batch the edges_among edge read ([936b9fd](https://github.com/ScriptedAlchemy/tracedecay/commit/936b9fd7dfcb8ce7dc1150e5c9bb3c0dec2274fc))
* **code-index:** edges_among returns bare edges ([7fec32a](https://github.com/ScriptedAlchemy/tracedecay/commit/7fec32aa12b292bbef6443d025d9be41b5de85b6))
* **code-index:** sample git metadata through retained topology ([56bf72c](https://github.com/ScriptedAlchemy/tracedecay/commit/56bf72c816008b6759e962bf479b5cf71506f796))
* **code-index:** stop the readiness waits competing with the rebuild ([7054463](https://github.com/ScriptedAlchemy/tracedecay/commit/7054463a56d574af04d5f062fa7f67fad9eaa500))
* **code-index:** walk qualified Rust paths once per reference ([8eddbc8](https://github.com/ScriptedAlchemy/tracedecay/commit/8eddbc89015f6606c86c384dad0c6b7729522a59))
* **daemon:** wake the composition code-index wait on seat changes ([996140a](https://github.com/ScriptedAlchemy/tracedecay/commit/996140af1952517f659b2607915df3222896fa05))
* **mcp:** box the oversized futures on instrumented await paths ([88507a2](https://github.com/ScriptedAlchemy/tracedecay/commit/88507a283ec6302ed8f9b56b68f0eb2281c306ac))
* port measured git-metadata and clone-census improvements from [#1577](https://github.com/ScriptedAlchemy/tracedecay/issues/1577)/[#1580](https://github.com/ScriptedAlchemy/tracedecay/issues/1580) ([ac4e0b8](https://github.com/ScriptedAlchemy/tracedecay/commit/ac4e0b83e689a5c2b7206b1d790e4328beed5faa))
* **query:** validate each stored clone payload once per census ([c18b3e6](https://github.com/ScriptedAlchemy/tracedecay/commit/c18b3e611da19db2ebf555eb2811cefcffff4a9b))


### Reverts

* **code-index:** keep the terminal clone-warmup verdict ([ab0bd06](https://github.com/ScriptedAlchemy/tracedecay/commit/ab0bd0652d9eeb66d1091243ec7fd66ef1d3aa31))

## [0.1.0-beta.47](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.46...v0.1.0-beta.47) (2026-09-18)


### Bug Fixes

* **cli:** cap repeated completed tool results at three attempts ([77c5504](https://github.com/ScriptedAlchemy/tracedecay/commit/77c55040d6421c1a7ef9e268343fbb6cfdabb9a2))
* **cli:** cap repeated completed tool results at three attempts ([c857075](https://github.com/ScriptedAlchemy/tracedecay/commit/c8570754ba35bdf06bf1ab5b48dace7cbfe22e5f))
* **clones:** bound body bytes before tokenizing large literals ([542d28c](https://github.com/ScriptedAlchemy/tracedecay/commit/542d28c4c04c6a074630e9b3ac22e2d878bf9305))
* **clones:** bound body bytes before tokenizing large literals ([941d908](https://github.com/ScriptedAlchemy/tracedecay/commit/941d908ba92c043c561ff4d69a6f1370ca7c3d41))
* **code-index:** shrink text builds to available memory headroom ([2a138f6](https://github.com/ScriptedAlchemy/tracedecay/commit/2a138f68d9c7a9eba02a6a1741e09412c62d8bde))
* **code-index:** shrink text builds to available memory headroom ([0ae9fad](https://github.com/ScriptedAlchemy/tracedecay/commit/0ae9fad50e4daa2ac92e1e51c00fea5b2348132a))

## [0.1.0-beta.46](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.45...v0.1.0-beta.46) (2026-09-18)


### Bug Fixes

* **code-index:** never join clone backfill from a freshness read ([b3e3d4a](https://github.com/ScriptedAlchemy/tracedecay/commit/b3e3d4ab7a77a89ed5dab8c6195b027507762190))
* **code-index:** never join clone backfill from a freshness read ([d86fd22](https://github.com/ScriptedAlchemy/tracedecay/commit/d86fd22b4901d4b209894142fb50683ae673d1a5))
* **code-index:** preserve deterministic text sizing evidence ([9aae729](https://github.com/ScriptedAlchemy/tracedecay/commit/9aae7293a0139c03e569a88846dfc787514a319f))
* **code-index:** preserve deterministic text sizing evidence ([8e75b08](https://github.com/ScriptedAlchemy/tracedecay/commit/8e75b0873aeb17a0123d00ecc740471c0c6a31cd))
* **code-index:** prune nested repositories from the parent source walk ([89384bc](https://github.com/ScriptedAlchemy/tracedecay/commit/89384bcd33184478cc38228413c48ddc0a9368c2))
* **code-index:** prune nested repositories from the parent source walk ([836c366](https://github.com/ScriptedAlchemy/tracedecay/commit/836c3665c168a92a056bb6381b658a739cd09f36))
* **code-index:** restore queued rebuild truth and decoded seats ([c3c57ad](https://github.com/ScriptedAlchemy/tracedecay/commit/c3c57addb1e3d309e723f27d983d5be058cf73de))
* **code-index:** restore queued rebuild truth and decoded seats ([f1c025e](https://github.com/ScriptedAlchemy/tracedecay/commit/f1c025ebe0535d91e2383362f640492d3b30e1bd))
* **global-db:** name the exact field in a session projection collision ([bfd53c0](https://github.com/ScriptedAlchemy/tracedecay/commit/bfd53c0171aefc6bd23bab0c7a0adbc49dc30270))
* **global-db:** name the exact field in a session projection collision ([b92d95b](https://github.com/ScriptedAlchemy/tracedecay/commit/b92d95b6b4b545387c9d58b28fdb6c19f400d00d))
* **global-db:** repair stale projection rows under current provenance ([19ab9f8](https://github.com/ScriptedAlchemy/tracedecay/commit/19ab9f89379c96d4f5b68de8f1e41af6bf06f494))
* **global-db:** repair stale projection rows under current provenance ([c55058a](https://github.com/ScriptedAlchemy/tracedecay/commit/c55058a3ac4802f9203f7ffd6c1900c0813d6bbc))
* **global-db:** restore a missing uniquely owned projection session ([905758b](https://github.com/ScriptedAlchemy/tracedecay/commit/905758b38ed1dfd757a89fad17489ee523508907))
* **global-db:** restore a missing uniquely owned projection session ([b7c9b0d](https://github.com/ScriptedAlchemy/tracedecay/commit/b7c9b0d2b547f147926966fe6245f88afb12ba57))
* **host-admission:** classify typed session projection collisions ([da8da59](https://github.com/ScriptedAlchemy/tracedecay/commit/da8da5970b998fdd6349d0783eabf9e324a7f421))
* **host-admission:** classify typed session projection collisions ([582bc92](https://github.com/ScriptedAlchemy/tracedecay/commit/582bc929f638161b62ad9e89b32fb89d41488cae))
* **lcm:** return unavailable health as the doctor's partial answer ([b2170aa](https://github.com/ScriptedAlchemy/tracedecay/commit/b2170aaf1f7e3ca98df66bded43fedc8bd8bdffc))
* **lcm:** return unavailable health as the doctor's partial answer ([93b1415](https://github.com/ScriptedAlchemy/tracedecay/commit/93b141560e39bdad57c55e9f4aa35f40369b1f9a))
* **memory:** apply host reserve before the cgroup service ceiling ([a4cf384](https://github.com/ScriptedAlchemy/tracedecay/commit/a4cf384941ff9d4e113129103a1178ce29ead0ff))
* **memory:** apply host reserve before the cgroup service ceiling ([74f6c14](https://github.com/ScriptedAlchemy/tracedecay/commit/74f6c149db76883673ee586623bdd119b0929a46))
* **release:** verify attestations from the master-ref ship workflow ([612a7bd](https://github.com/ScriptedAlchemy/tracedecay/commit/612a7bd9c0ec7af04eca22f71054923798de20e8))
* **release:** verify attestations from the master-ref ship workflow ([08fac7d](https://github.com/ScriptedAlchemy/tracedecay/commit/08fac7d69e7586ee1496d0b42abfd37ca88d4648))

## [0.1.0-beta.45](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.44...v0.1.0-beta.45) (2026-09-18)


### Bug Fixes

* **clones:** bound clone bodies by tokens, not source bytes ([a10c021](https://github.com/ScriptedAlchemy/tracedecay/commit/a10c0211bb02301b2af10aae0bd3389335453936))
* **clones:** bound clone bodies by tokens, not source bytes ([7f19751](https://github.com/ScriptedAlchemy/tracedecay/commit/7f19751069e154faa427d10fc23775f64683e8fe))
* **code-index:** move every extractor revision for the clone-body bound ([c7eb62e](https://github.com/ScriptedAlchemy/tracedecay/commit/c7eb62eaea31bfbe707fcf5181b9aa519db75344))
* **code-index:** move every extractor revision for the clone-body bound ([fe58bba](https://github.com/ScriptedAlchemy/tracedecay/commit/fe58bba408d9a9014030646e0d6b48e52d5f35b3))


### Performance Improvements

* **cli:** ship mimalloc in the production feature ([c183290](https://github.com/ScriptedAlchemy/tracedecay/commit/c1832900046af7ec6c79a1def6a08d0e556c69e3))
* **cli:** ship mimalloc in the production feature ([9981f98](https://github.com/ScriptedAlchemy/tracedecay/commit/9981f9819669d4100006464c5caa54916ae67b81))
* **release:** run tag builds on master so dependency caches survive ([049289a](https://github.com/ScriptedAlchemy/tracedecay/commit/049289aabe1d6044282adcfacc95467013d0f16a))
* **release:** run tag builds on master so dependency caches survive ([3ac7ae1](https://github.com/ScriptedAlchemy/tracedecay/commit/3ac7ae16406d8539b32ca58f34628cdf64f95bdc))

## [0.1.0-beta.44](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.43...v0.1.0-beta.44) (2026-09-18)


### Bug Fixes

* **clones:** exclude oversized bodies instead of parking the projection ([3d64ef5](https://github.com/ScriptedAlchemy/tracedecay/commit/3d64ef5b2dc1d7be5034ce452e51f069c34b2955))
* **clones:** exclude oversized bodies instead of parking the projection ([51db8b9](https://github.com/ScriptedAlchemy/tracedecay/commit/51db8b98bb1588286b926245dc94ecabeec02d9d))
* **release:** upload only the beta archive as the binary artifact ([2f44a63](https://github.com/ScriptedAlchemy/tracedecay/commit/2f44a63aa3f0d19655da74df974037dfbe0503fd))
* **release:** upload only the beta archive as the binary artifact ([ba2bf3c](https://github.com/ScriptedAlchemy/tracedecay/commit/ba2bf3c49e0dd60fe9ca9ab397be74a5288d3cd4))

## [0.1.0-beta.43](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.42...v0.1.0-beta.43) (2026-09-18)


### Bug Fixes

* **release:** publish every target that built instead of none ([de16f23](https://github.com/ScriptedAlchemy/tracedecay/commit/de16f2339080da5f6b17ac941d9414237b882b24))
* **release:** publish every target that built instead of none ([2c66895](https://github.com/ScriptedAlchemy/tracedecay/commit/2c66895288706d2c1f60cc5f0b7e5de130da9f5a))
* **release:** verify the MCPB with unzip so the recorded mode survives ([5a032b3](https://github.com/ScriptedAlchemy/tracedecay/commit/5a032b3cfbd9fbd6440f9bc05dcda6f5a735f400))
* **release:** verify the MCPB with unzip so the recorded mode survives ([8d145b4](https://github.com/ScriptedAlchemy/tracedecay/commit/8d145b4675164c285753a10516126b9562a4e8ee))

## [0.1.0-beta.42](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.41...v0.1.0-beta.42) (2026-09-18)


### Performance Improvements

* **daemon:** stop capping glibc malloc arenas in the service unit ([717c223](https://github.com/ScriptedAlchemy/tracedecay/commit/717c223670c4d5bc730c07ed50a5a28681d02c4c))
* **daemon:** stop capping glibc malloc arenas in the service unit ([4d72053](https://github.com/ScriptedAlchemy/tracedecay/commit/4d72053e770bb8146ceea16f2cdc798bb0765a5e))
* **release:** take dist acceptance off the beta ship path ([#1587](https://github.com/ScriptedAlchemy/tracedecay/issues/1587)) ([e19b95a](https://github.com/ScriptedAlchemy/tracedecay/commit/e19b95ab05bb959335615506f5cd1c32b8b8285b))

## [0.1.0-beta.41](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.40...v0.1.0-beta.41) (2026-09-18)


### Bug Fixes

* **code-index:** keep graph-off text serving terminal without a seat ([#1569](https://github.com/ScriptedAlchemy/tracedecay/issues/1569)) ([44acc8a](https://github.com/ScriptedAlchemy/tracedecay/commit/44acc8a1bca47e4dc3ae7d8be93bd6c6c44b6d0f))
* **code-index:** withhold current while the serving seat lags ([5cf3482](https://github.com/ScriptedAlchemy/tracedecay/commit/5cf3482fa85c94309301e2fb7547ecc6b92f2d76))
* **configuration:** converge retired core settings out of old snapshots ([4d8c365](https://github.com/ScriptedAlchemy/tracedecay/commit/4d8c36597ddd8e0a30dc798f3aa438c878cee0b8))
* **configuration:** converge retired core settings out of old snapshots ([475fb53](https://github.com/ScriptedAlchemy/tracedecay/commit/475fb53f734c38e55ea03caa14c8bdc1a5823161))
* **release:** build packaged crates against the workspace lockfile ([89a3423](https://github.com/ScriptedAlchemy/tracedecay/commit/89a34237d86b41d7e6ed66a41bbddfa30107e133))
* **release:** re-apply workspace path patches in distribution acceptance ([34fa6d0](https://github.com/ScriptedAlchemy/tracedecay/commit/34fa6d0e98718d08295b1f73030084c0153e8d84))
* **surface:** name the field a refused application request failed on ([3352774](https://github.com/ScriptedAlchemy/tracedecay/commit/33527745b0b73d01e686af8c287a55eba11ff5ba))
* **surface:** name the field a refused application request failed on ([729ca26](https://github.com/ScriptedAlchemy/tracedecay/commit/729ca26a7335cde8fe78ee9f1eda6a815a273d6e))


### Performance Improvements

* **index:** share clone-body tokens; scan secrets with the DFA ([1e454ff](https://github.com/ScriptedAlchemy/tracedecay/commit/1e454fffb8f913b6d25bb8efec5b02b82fb69b14))
* **index:** share clone-body tokens; scan secrets with the DFA ([1518721](https://github.com/ScriptedAlchemy/tracedecay/commit/1518721f370cf31db954a226a559898ca78da66a))

## [0.1.0-beta.40](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.39...v0.1.0-beta.40) (2026-09-17)


### Features

* **agents:** add deterministic delegation topology layout ([6ad0cf6](https://github.com/ScriptedAlchemy/tracedecay/commit/6ad0cf6ae2627b5a9911fa6d07cd010f9efab91f))
* **agents:** compose topology, inspector and authority register ([13bec38](https://github.com/ScriptedAlchemy/tracedecay/commit/13bec38b3a5a6d81305125717f814c2e4b7aca08))
* **automations:** implement lookbook V2 scheduler and run ledger ([073b214](https://github.com/ScriptedAlchemy/tracedecay/commit/073b214ad1efc6c3b4be33b5aad5b2877209b0a7))
* **brain:** draw the registry field as a luminous Three.js scene ([a32836a](https://github.com/ScriptedAlchemy/tracedecay/commit/a32836a8f10d8476dd1fabcc75003a4a065b0e4d))
* **code:** implement the Cortex lens as the semantic cortex plate ([fa9bb7f](https://github.com/ScriptedAlchemy/tracedecay/commit/fa9bb7fbee4971c556e90f1da3c79db77834aa7f))
* **dashboard-api:** type savings models route with provider attribution ([274392a](https://github.com/ScriptedAlchemy/tracedecay/commit/274392afd887dbc7a1e130bbaaa780181595ffb2))
* **dashboard:** adopt V2 night-glass tokens and Archivo display face ([cd99fb7](https://github.com/ScriptedAlchemy/tracedecay/commit/cd99fb7bc62c77f319c9975f8203acc363cdabc9))
* **dashboard:** rebuild shell chrome on the V2 lookbook rail ([153ea00](https://github.com/ScriptedAlchemy/tracedecay/commit/153ea008713d627e030c1aa4944521d3bb9863b9))
* **dashboard:** redesign Costs as provider spend attribution ([b79de0e](https://github.com/ScriptedAlchemy/tracedecay/commit/b79de0e34717123579830a5dc7de2b1d65649930))
* **delivery:** add evidence ladder, umbrella, journey and review models ([9033ea8](https://github.com/ScriptedAlchemy/tracedecay/commit/9033ea86e20411e2e1181705751e31be61359757))
* **delivery:** add the exact review workspace over provider projections ([f49bfa9](https://github.com/ScriptedAlchemy/tracedecay/commit/f49bfa98afe74dafdda9d66c7954ea99b5c011fd))
* **delivery:** add the horizontal PR journey field and episode table ([f310a35](https://github.com/ScriptedAlchemy/tracedecay/commit/f310a354949096273d1914c54c7f8b1caed096af))
* **delivery:** add umbrella outcomes and local-first wing ([250c57a](https://github.com/ScriptedAlchemy/tracedecay/commit/250c57a6a10738c5721809c008c7ba3f1c2a8e3b))
* **delivery:** admit inbox HTTP proof and proximity attention ([76bf002](https://github.com/ScriptedAlchemy/tracedecay/commit/76bf0025c4c4ad4580b77f982ffafbc93445bb2e))
* **delivery:** join proximity into attention sources ([6893029](https://github.com/ScriptedAlchemy/tracedecay/commit/689302920c6b112152e2a4d4ba68c6340330043e))
* **delivery:** own proximity join on typed server authority ([658b062](https://github.com/ScriptedAlchemy/tracedecay/commit/658b062e4a35a0a986233d1eaf72c26e063e9bc7))
* **delivery:** rebuild inbox with field, filters, inspector, table ([a88e432](https://github.com/ScriptedAlchemy/tracedecay/commit/a88e4327105eae919cb532e144772e14bbd62b06))
* **delivery:** wire proximity attention into the delivery ui ([0802af2](https://github.com/ScriptedAlchemy/tracedecay/commit/0802af2afd333b86d70ecc399cfad39e4ae57d48))
* **explorer:** four independent lanes, hover-inspect, typed absences ([a685d76](https://github.com/ScriptedAlchemy/tracedecay/commit/a685d76c8c54ea56608b496b438c85f056eb7af2))
* **explorer:** surface source freshness and count evidence per lane ([cc23d9a](https://github.com/ScriptedAlchemy/tracedecay/commit/cc23d9afe713181318d45f74149a6e936e9d01d4))
* **extraction:** name dotted Rust calls on typed bindings by type ([aa0a5c5](https://github.com/ScriptedAlchemy/tracedecay/commit/aa0a5c5ff54e46941466525b6cb80145d9853651))
* **knowledge:** bring the selected fact's ledger row into view ([d126207](https://github.com/ScriptedAlchemy/tracedecay/commit/d126207eb977f4487965b70fffcb8a8ccf6fc344))
* **knowledge:** compose facts camera as constellation and inspector ([97f6cff](https://github.com/ScriptedAlchemy/tracedecay/commit/97f6cff320b627ceac8510e15cab892021edd08f))
* **loom:** add hybrid canvas and svg temporal scene renderer ([d8bcb11](https://github.com/ScriptedAlchemy/tracedecay/commit/d8bcb11b0722f50b0e7d4b283af816ce3aa29ddd))
* **loom:** add renderer-neutral temporal journey projection and layout ([2d59c3b](https://github.com/ScriptedAlchemy/tracedecay/commit/2d59c3b21987c5d5bdbb124e91ffe43841d74b98))
* **loom:** replace weave lane chart with temporal execution field ([1396c78](https://github.com/ScriptedAlchemy/tracedecay/commit/1396c7891af0b6433e8c3a3618a766b9c14615e0))
* **observatory:** system evidence overview with inspector ([1efa12c](https://github.com/ScriptedAlchemy/tracedecay/commit/1efa12cde6bf72a9990c96aaaf394f25a148c23f))
* **sessions:** implement lookbook V2 timeline, index and inspector ([2df0adb](https://github.com/ScriptedAlchemy/tracedecay/commit/2df0adb88ec9328a63b50dd0f44ac243c8cc81a9))
* **settings:** implement effective configuration review surface ([d2acb82](https://github.com/ScriptedAlchemy/tracedecay/commit/d2acb82bec6c41e1a91d9e07d757311a5606984a))
* **shell:** let status registers carry their own glyph ([ecba682](https://github.com/ScriptedAlchemy/tracedecay/commit/ecba6820b43b54e3b3d62f2213c89408a717f9d1))
* **shell:** let workspaces publish status-strip registers ([7c05dda](https://github.com/ScriptedAlchemy/tracedecay/commit/7c05dda96fb13156dfc7b85c8cc28fc2a3b1dff6))
* TraceDecay V2 delivery (PR8–PR13) + daemon performance, memory, and reliability overhaul ([e13a353](https://github.com/ScriptedAlchemy/tracedecay/commit/e13a35319f1c5de99e310a32d180dab3f54a802a))
* **ui:** add evidence-grade tag and UTC clock formatter ([33f4e3a](https://github.com/ScriptedAlchemy/tracedecay/commit/33f4e3a7f14525bebf4b1926b37967788c1c3482))
* **viz:** add a HUD overlay slot over the graph canvas box ([43de885](https://github.com/ScriptedAlchemy/tracedecay/commit/43de885762aef5f66740e81c144e9d9d01728959))
* **work:** compose inspector, activity ledger, and register strip ([b938d4c](https://github.com/ScriptedAlchemy/tracedecay/commit/b938d4c36c1cc897e9419aebf3d77eb766bb290c))
* **work:** draw the task dependency board from the graph authority ([8cc3873](https://github.com/ScriptedAlchemy/tracedecay/commit/8cc38737460fcd514282644d263f18bf4397e747))
* **workflows:** implement the V2 definition lifecycle ledger ([0b59d18](https://github.com/ScriptedAlchemy/tracedecay/commit/0b59d1864c91edb607ce324e150ef102ef65daeb))


### Bug Fixes

* **agents:** keep aperture labels legible on the light shell ([bdaf23e](https://github.com/ScriptedAlchemy/tracedecay/commit/bdaf23ea89db21b5a5a97572dc3857644d6035c4))
* **agents:** resolve review findings on inspection and folding ([31f2e80](https://github.com/ScriptedAlchemy/tracedecay/commit/31f2e8058c4bacbd7ff2efc97ddd5098df3613f2))
* **automation:** store skill usage in per-skill files ([0cb1012](https://github.com/ScriptedAlchemy/tracedecay/commit/0cb1012b6f56abbac1b7fb70b1e6d3939ad28ef9))
* **boundary:** validate at edges and stop re-parsing admitted values ([0620a6c](https://github.com/ScriptedAlchemy/tracedecay/commit/0620a6c2f48e6162253fa322297084e92b10780f))
* **brain:** keep scene controls accessible and release GL contexts ([35d36c5](https://github.com/ScriptedAlchemy/tracedecay/commit/35d36c5e2c97fc9c98db61a0f1c498d7e7f2e5d7))
* **brain:** place labels whole, cool heat under reduced motion ([b966589](https://github.com/ScriptedAlchemy/tracedecay/commit/b966589b697c914e2c2ea1a7f305ac65bd640fe9))
* **build:** clear clippy on the second merged PR train ([bcbac20](https://github.com/ScriptedAlchemy/tracedecay/commit/bcbac206bcd8edc671e2e982de9e9d72fea0c778))
* **ci:** repair documentation, dogfood, and Hawk gates ([ca3dab8](https://github.com/ScriptedAlchemy/tracedecay/commit/ca3dab8df1d3214fab0301a38f2028d29241a9db))
* **ci:** use the configured Hawk production entry point ([1fe860b](https://github.com/ScriptedAlchemy/tracedecay/commit/1fe860bb9055251732b1f31477808e6d488afb95))
* clear tip Format and Clippy failures ([5a0e9f1](https://github.com/ScriptedAlchemy/tracedecay/commit/5a0e9f14f83ac60838fa160d6aa036ed1cf01618))
* **cli:** honour explicit --project verbatim for registry reads ([3902b36](https://github.com/ScriptedAlchemy/tracedecay/commit/3902b368bdc82349d454175fb33739352a6ccf42))
* **cli:** proceed on reversible work without a human prompt ([3ea6373](https://github.com/ScriptedAlchemy/tracedecay/commit/3ea6373e9b68d77f09f8205eeb88fef9849049c7))
* **code-index-runtime:** clear clippy lints from merged lanes ([5941902](https://github.com/ScriptedAlchemy/tracedecay/commit/5941902bb246a33914ec925181faa2fb33f87a07))
* **code-index-runtime:** count the clone backfill apart from passes ([aa78e4d](https://github.com/ScriptedAlchemy/tracedecay/commit/aa78e4d82fd0077ccd1a84573d315ef3acde1f56))
* **code-index-runtime:** defer clone backfill until seat matches ([b6aafa5](https://github.com/ScriptedAlchemy/tracedecay/commit/b6aafa5b067cf1ae26de87b609ad716a5a9d73f8))
* **code-index-runtime:** drive the clone backfill on demand after seat ([dcc942b](https://github.com/ScriptedAlchemy/tracedecay/commit/dcc942b89b361cf7a3ab650d80ffa27d3d095662))
* **code-index-runtime:** drop stray brace from wedge-sync merge ([90726f9](https://github.com/ScriptedAlchemy/tracedecay/commit/90726f915a613e1d4d2fb8a4d8ec500a383471c3))
* **code-index-runtime:** keep freshness fresh during clone backfill ([1461c7e](https://github.com/ScriptedAlchemy/tracedecay/commit/1461c7e37ae659b8c3326cf43df1cc71c437fcb3))
* **code-index-runtime:** probe text projection work without waiting ([292a5ef](https://github.com/ScriptedAlchemy/tracedecay/commit/292a5ef7f5047b2737b639d0c7b5ebc9ec13be74))
* **code-index-runtime:** read retained segments under a shared lock ([8c78bdd](https://github.com/ScriptedAlchemy/tracedecay/commit/8c78bddae63f07c74d61d544a654139e95a8cd3e))
* **code-index-runtime:** read retained segments under a shared lock ([e0c0c81](https://github.com/ScriptedAlchemy/tracedecay/commit/e0c0c81452cd970a9ae8231045690bcff217e6e7))
* **code-index-runtime:** run the clone backfill outside the pass guard ([5cc401a](https://github.com/ScriptedAlchemy/tracedecay/commit/5cc401a1df0601672ef6d70ed4e6c20e0f1edaca))
* **code-index-runtime:** seat before clone backfill; share owners-ready ([#1103](https://github.com/ScriptedAlchemy/tracedecay/issues/1103)) ([0dbf47e](https://github.com/ScriptedAlchemy/tracedecay/commit/0dbf47e9e41493e31a9a627a4edf606b08b66908))
* **code-index-runtime:** seat the graph before the clone backfill ([ef6fb44](https://github.com/ScriptedAlchemy/tracedecay/commit/ef6fb4422f574f97990427bb0d53c1ae655aefab))
* **code-index-runtime:** share owners-ready for seat and replay ([05bd656](https://github.com/ScriptedAlchemy/tracedecay/commit/05bd656972ef2b4476efe61982c6286f218816b3))
* **code-index-runtime:** wake clone backfill after the seat ([06e318f](https://github.com/ScriptedAlchemy/tracedecay/commit/06e318f4c7ccc4242c245b3b9258bdd899017b8f))
* **code-index-runtime:** wake deferred mount after root insert ([d9488c8](https://github.com/ScriptedAlchemy/tracedecay/commit/d9488c8aff0dd2b90dddd2254f907c1d8a321786))
* **code-index:** abstain from constructor-name type inference ([2ef6aa2](https://github.com/ScriptedAlchemy/tracedecay/commit/2ef6aa29609ac18cf7f1892dbfd2bd6ba084049c))
* **code-index:** admit non-git project initialization ([a3c351e](https://github.com/ScriptedAlchemy/tracedecay/commit/a3c351e084958e4155a218a6b880b67be652f189))
* **code-index:** admit non-git project initialization ([d9855d1](https://github.com/ScriptedAlchemy/tracedecay/commit/d9855d110332c2bc256e28d87b12445718a21984))
* **code-index:** admit public trait method callers ([a8c1059](https://github.com/ScriptedAlchemy/tracedecay/commit/a8c1059ab232158565f2e29c47318a97acb73bd7))
* **code-index:** admit via typed convergence park ([a1c9fca](https://github.com/ScriptedAlchemy/tracedecay/commit/a1c9fca3fd80abad648519adf51582f0c4200dc3))
* **code-index:** bind inherent methods only to their own type definition ([9027a7d](https://github.com/ScriptedAlchemy/tracedecay/commit/9027a7dba015dc04fcb78f65d0678f5571743231))
* **code-index:** bind inherent methods only to their own type definition ([690c161](https://github.com/ScriptedAlchemy/tracedecay/commit/690c161b4365588a179d9437596092d23ebcad72))
* **code-index:** bind qualified Rust paths through crate re-exports ([30be440](https://github.com/ScriptedAlchemy/tracedecay/commit/30be440211b2da79305f53e08d1f70325c1912e0))
* **code-index:** bind renewed source proof to an unproven seat ([e4904c8](https://github.com/ScriptedAlchemy/tracedecay/commit/e4904c88a2da7224e529f7e4b7faede84efe1598))
* **code-index:** bound all generation store locks ([35fd34a](https://github.com/ScriptedAlchemy/tracedecay/commit/35fd34ae2d31490976229a1951bb03290858daa7))
* **code-index:** box the non-canonical clone order detail ([f6619c2](https://github.com/ScriptedAlchemy/tracedecay/commit/f6619c2296daf629f3eba65a0ece1a218d98c3c8))
* **code-index:** clear clippy denials in scheduler ([713660a](https://github.com/ScriptedAlchemy/tracedecay/commit/713660acb7bc9465e8bccab83bc5ad61c47cd2d6))
* **code-index:** compile against non-enumerated reuse ([49dc83e](https://github.com/ScriptedAlchemy/tracedecay/commit/49dc83e8fbb47152fb3f4c6ad1ec56c53023c0ff))
* **code-index:** consult the publication park, not a worker bool ([7a383ee](https://github.com/ScriptedAlchemy/tracedecay/commit/7a383ee638e653829294ae5554b1118c9f06f35f))
* **code-index:** contain later chunk panics in the sweep ([2ede030](https://github.com/ScriptedAlchemy/tracedecay/commit/2ede0308cb2c94b7e538ab3f68c096fe84eda413))
* **code-index:** deduplicate admission test imports ([92e44cc](https://github.com/ScriptedAlchemy/tracedecay/commit/92e44cc09ab997c686d5a5a41a0fd664582f704e))
* **code-index:** drop removed reused chunk list ([6a5982e](https://github.com/ScriptedAlchemy/tracedecay/commit/6a5982e2446ef7675bb2dd4a310967612605742d))
* **code-index:** drop unreachable admission arm ([626367a](https://github.com/ScriptedAlchemy/tracedecay/commit/626367a409cb72992aabd03d39ccffb411926d52))
* **code-index:** durable Arc-share lineage and reused seal ([132b6cd](https://github.com/ScriptedAlchemy/tracedecay/commit/132b6cd99880d7ba37079761576deab51574e125))
* **code-index:** durable Arc-share lineage and reused seal ([48008ec](https://github.com/ScriptedAlchemy/tracedecay/commit/48008ec85df06e91eb90bfea496baebacb1d9b48))
* **code-index:** fail closed on query reconcile admission ([b955793](https://github.com/ScriptedAlchemy/tracedecay/commit/b955793fc64b137cb80861603a4bbdcff5d6bb18))
* **code-index:** fold final scheduler closeout into [#707](https://github.com/ScriptedAlchemy/tracedecay/issues/707) ([aeea959](https://github.com/ScriptedAlchemy/tracedecay/commit/aeea959669fb259f5f58abd8829bf1911da62826))
* **code-index:** fold public trait method callers into [#707](https://github.com/ScriptedAlchemy/tracedecay/issues/707) ([9fbf169](https://github.com/ScriptedAlchemy/tracedecay/commit/9fbf169fe6ef3a9822d64016760266f49ca21cf9))
* **code-index:** keep activation and caller outcomes truthful ([94485c5](https://github.com/ScriptedAlchemy/tracedecay/commit/94485c5d88adc7e2757779327a991bcb5b8c1419))
* **code-index:** keep chunk verification ordered ([0f6bef7](https://github.com/ScriptedAlchemy/tracedecay/commit/0f6bef7c0d586c328122b5212d2ef0711f70d29b))
* **code-index:** keep pool failures out of identity_validation ([5ff0ebb](https://github.com/ScriptedAlchemy/tracedecay/commit/5ff0ebb56726a827c8a0856f60dade90e56f6882))
* **code-index:** keep pool failures out of identity_validation ([1bdf810](https://github.com/ScriptedAlchemy/tracedecay/commit/1bdf810fe788fc26e273cc0e0030da545d681487))
* **code-index:** keep restricted re-exports and shared reads truthful ([9b16f30](https://github.com/ScriptedAlchemy/tracedecay/commit/9b16f302b37318215b9536ec5657a941e7033093))
* **code-index:** keep reused_chunks as u64 through cadence ([7ab493e](https://github.com/ScriptedAlchemy/tracedecay/commit/7ab493ecce3e35c1fe7512a2059ccd916f86a122))
* **code-index:** keep std module paths off same-stem project files ([57aaf7d](https://github.com/ScriptedAlchemy/tracedecay/commit/57aaf7d6f35be067f312df44836dccc10076c581))
* **code-index:** keep std module paths off same-stem project files ([8036482](https://github.com/ScriptedAlchemy/tracedecay/commit/80364826e747cb12ff6b31c3829f3e23d1b6fb04))
* **code-index:** map DomainError to 1:1 reason codes ([584fb80](https://github.com/ScriptedAlchemy/tracedecay/commit/584fb80eac65feae34afa2bece678ab02b69fc69))
* **code-index:** match generic impls by nominal owner ([cbfd6d4](https://github.com/ScriptedAlchemy/tracedecay/commit/cbfd6d47a64f237014579d9566269695061f8182))
* **code-index:** preserve admitted branch generation wake ([07e827f](https://github.com/ScriptedAlchemy/tracedecay/commit/07e827f737442e36d6368cf3661e3a500c4841e0))
* **code-index:** preserve pending clone backfill wake ([ec3f5f7](https://github.com/ScriptedAlchemy/tracedecay/commit/ec3f5f781aa1e315b79c33762190b38ea9d4ef65))
* **code-index:** preserve semantics across train merges ([8afb9f7](https://github.com/ScriptedAlchemy/tracedecay/commit/8afb9f7f19171fa7e42cb4e0f2bf6886341c35c0))
* **code-index:** preserve semantics across train merges ([5d91f84](https://github.com/ScriptedAlchemy/tracedecay/commit/5d91f84ccbd1fa0de154a6e812fa81557a0ce2f7))
* **code-index:** preserve typed causes after tip rebase ([ec15f93](https://github.com/ScriptedAlchemy/tracedecay/commit/ec15f932d85a1e510a42f3438f4dd578caea8665))
* **code-index:** prove each reused chunk before the seal ([413cc4d](https://github.com/ScriptedAlchemy/tracedecay/commit/413cc4dedb4715260206058ad7d9d3d17565684f))
* **code-index:** prove reused complement before accepting seal ([f84f494](https://github.com/ScriptedAlchemy/tracedecay/commit/f84f49414f13bbb7720e7a4c05d39f8fe6fc64a3))
* **code-index:** prove reused complement before accepting seal ([b1125f6](https://github.com/ScriptedAlchemy/tracedecay/commit/b1125f6daade3649003577b3632cf792f87462ce))
* **code-index:** read terminal publication park not a local flag ([dd88cb6](https://github.com/ScriptedAlchemy/tracedecay/commit/dd88cb68ff2d00ee7f59ee347b9af8624ea7f54e))
* **code-index:** require reembed rows on profile replay ([2a68b3e](https://github.com/ScriptedAlchemy/tracedecay/commit/2a68b3e40d8c81be512f7be02b8289e6cbf669ee))
* **code-index:** resolve inherent impls of submodule re-exported types ([844b89c](https://github.com/ScriptedAlchemy/tracedecay/commit/844b89c11645b1fe12b32a2b937305b2271e0d5e))
* **code-index:** resolve inherent impls of submodule re-exported types ([6903957](https://github.com/ScriptedAlchemy/tracedecay/commit/690395730dc33cf9f22cc598ca54798d15fc2484))
* **code-index:** resolve qualified Rust paths and typed-receiver callers ([3128498](https://github.com/ScriptedAlchemy/tracedecay/commit/312849889c041ba067f75cd914f9f08d4b786c83))
* **code-index:** restore Arc-share seals without live parent ([bbff983](https://github.com/ScriptedAlchemy/tracedecay/commit/bbff98322106e59c8f8031d6eaad8f77887a7309))
* **code-index:** restore nested admission fix lost in integration ([7586101](https://github.com/ScriptedAlchemy/tracedecay/commit/758610142dd27501c104f00e1136402c761e5443))
* **code-index:** restore nested admission fix lost in integration ([76a8e78](https://github.com/ScriptedAlchemy/tracedecay/commit/76a8e78384b21dfbc39b4703c91ce8450e440fca))
* **code-index:** restore Type::method recall for trait-impl UFCS ([fd62fe8](https://github.com/ScriptedAlchemy/tracedecay/commit/fd62fe8564ee47fed8801baf4fe01f43958e998f))
* **code-index:** retire sealed revision 11 for parent-delta seals ([c2d6438](https://github.com/ScriptedAlchemy/tracedecay/commit/c2d6438624dd66a99408aaaa6175d030e393e654))
* **code-index:** retire sealed revision 11 for parent-delta seals ([e358627](https://github.com/ScriptedAlchemy/tracedecay/commit/e358627c60892841716dc1da6721f0ef4966351d))
* **code-index:** return terminal sync admission ([2d741c1](https://github.com/ScriptedAlchemy/tracedecay/commit/2d741c17e4e48796ffd13e66a8c4c7e9f803c3a6))
* **code-index:** satisfy clippy on typed freshness reads ([e42c83c](https://github.com/ScriptedAlchemy/tracedecay/commit/e42c83c5ef6ae243af735ccab5db2c9454b8f445))
* **code-index:** settle ignored dependency admission ([4d95670](https://github.com/ScriptedAlchemy/tracedecay/commit/4d9567034d37ffa7563afe40ceeb40c15724fc38))
* **code-index:** stabilize Fresh reads and dirty retained seats ([a5206f6](https://github.com/ScriptedAlchemy/tracedecay/commit/a5206f6dd87cf76a2b96df2d7c53c45017aeeb7f))
* **code-index:** stop a cancelled redundancy scan before the next family ([b9ba671](https://github.com/ScriptedAlchemy/tracedecay/commit/b9ba67160c17267e85b11773165bf4067785770b))
* **code-index:** stop a cancelled redundancy scan before the next family ([50a2080](https://github.com/ScriptedAlchemy/tracedecay/commit/50a20807b5cc5dbd1261eee361a18e2e38ecc40f))
* **code-index:** stop a cancelled similar scan before the next page ([aacb4c1](https://github.com/ScriptedAlchemy/tracedecay/commit/aacb4c11721267ae68df136c336432cea6318f4a))
* **code-index:** stop a cancelled similar scan before the next page ([1cb1f36](https://github.com/ScriptedAlchemy/tracedecay/commit/1cb1f365f929dcd4599d5eb4483b056d07fe2571))
* **code-index:** stop arc-share seal before a divergent chunk ([376614c](https://github.com/ScriptedAlchemy/tracedecay/commit/376614caf781c0b9f64bec73e170deba56e9ecc8))
* **code-index:** stop repeated roles from sticking to one actor ([b28ea54](https://github.com/ScriptedAlchemy/tracedecay/commit/b28ea54712d5a32cd6010f639d99d2cd6cfc509c))
* **code-index:** type NonCanonical causes with reason codes ([d039bee](https://github.com/ScriptedAlchemy/tracedecay/commit/d039bee8928ffa5d73cf2eb73672825b24087ddc))
* **code-index:** type NonCanonical causes with reason codes ([db94991](https://github.com/ScriptedAlchemy/tracedecay/commit/db94991ce205f443cd7e02a1f238c42d55c7cfc1))
* **code-index:** type NonCanonical causes with reason codes ([1c1c199](https://github.com/ScriptedAlchemy/tracedecay/commit/1c1c199c4f6ddf2138b95f4f960da78ceebd502c))
* **code-index:** use question mark for method owner ([2b02cc2](https://github.com/ScriptedAlchemy/tracedecay/commit/2b02cc2d16f1e9250121125dfa5811afea329108))
* **code-index:** yield background-cpu units around chunk fan-outs ([3c311c7](https://github.com/ScriptedAlchemy/tracedecay/commit/3c311c7865dbab6fc65dc665c0fe8491090e7ed3))
* **code-index:** yield background-cpu units around chunk fan-outs ([f81df3b](https://github.com/ScriptedAlchemy/tracedecay/commit/f81df3b34f6588035a0043560fad0fd95a9e3d75))
* **code:** stack hover previews over the pin; bind Escape globally ([004bdfe](https://github.com/ScriptedAlchemy/tracedecay/commit/004bdfea95d082c71e59731f3f5d935b919103bb))
* **contracts:** alias similar/redundancy legacy wire schemas ([dfdd8d6](https://github.com/ScriptedAlchemy/tracedecay/commit/dfdd8d6010fa295bb8c0d499e3fdadf68624c773))
* **contracts:** represent similar protocol via revision range ([a402f9f](https://github.com/ScriptedAlchemy/tracedecay/commit/a402f9f59b77df9b82e9ab33a4db7cad8d138bec))
* converge retries after crash residue ([1d8f54f](https://github.com/ScriptedAlchemy/tracedecay/commit/1d8f54f479105256216058c6a971b2b385298f0a))
* **daemon:** classify stalled reads by reason code ([6f05293](https://github.com/ScriptedAlchemy/tracedecay/commit/6f0529324da185dd51ec8bb9c09b47409a5a99ed))
* **daemon:** decode partitioned generation in fan-out wait ([f40f81f](https://github.com/ScriptedAlchemy/tracedecay/commit/f40f81f9ea2bf7936712addc1829295dcc25996f))
* **daemon:** decode partitioned sealed gens in fan-out wait ([7d87d65](https://github.com/ScriptedAlchemy/tracedecay/commit/7d87d655ad187b2d6e4e2da683284bcc37e4bb04))
* **daemon:** decode partitioned sealed gens in fan-out wait ([2db3aad](https://github.com/ScriptedAlchemy/tracedecay/commit/2db3aad853aee788d85210c3b638ac8e0d29fbae))
* **daemon:** deliver proxied responses after host EOF ([31da7e6](https://github.com/ScriptedAlchemy/tracedecay/commit/31da7e67b3418f2b0ed2e8f0f2ffc255fcf1d2a9))
* **daemon:** deliver proxied responses after host EOF ([fb2af2d](https://github.com/ScriptedAlchemy/tracedecay/commit/fb2af2d8aaa3ef9c16b78c09fd31deb17fde874b))
* **daemon:** drop English graph-publication retry matchers ([f60afb1](https://github.com/ScriptedAlchemy/tracedecay/commit/f60afb1ad91fa319181e9f4f0746021db556e355))
* **daemon:** mount proximity early and align init wording ([41d3e24](https://github.com/ScriptedAlchemy/tracedecay/commit/41d3e2404b397904344a4e94465e72c22ae45f21))
* **daemon:** retry saturated opens by typed reason ([91c6f94](https://github.com/ScriptedAlchemy/tracedecay/commit/91c6f94924095d3776ce2c2b0886cb7c056c01d7))
* **daemon:** share one discovery deadline per initialize request ([5e4ee66](https://github.com/ScriptedAlchemy/tracedecay/commit/5e4ee66d600b9b28cd44ddbb6e3589f3ca87bb38))
* **daemon:** type journey transport retry reasons ([58e85f6](https://github.com/ScriptedAlchemy/tracedecay/commit/58e85f651ea794ef14b52a437fd8be796b451c3f))
* **dashboard-api:** name noncurrent freshness states ([20d2c01](https://github.com/ScriptedAlchemy/tracedecay/commit/20d2c01b1c88aac179b56d6d982a6f4ada07e734))
* **dashboard-api:** name noncurrent freshness states ([4bc30a7](https://github.com/ScriptedAlchemy/tracedecay/commit/4bc30a73477bed2dd2bbeacc891c2038cde9b288))
* **dashboard:** close freshness and relief claim gaps ([63ccb1f](https://github.com/ScriptedAlchemy/tracedecay/commit/63ccb1fed35592e65ae426208cd30f3b092cb3ea))
* **dashboard:** close freshness and relief claim gaps ([1e8b7b8](https://github.com/ScriptedAlchemy/tracedecay/commit/1e8b7b83673c2d430cffc2fe612c468ef6637f50))
* **dashboard:** drop controls that cannot finish ([bbc60d0](https://github.com/ScriptedAlchemy/tracedecay/commit/bbc60d0b00348310a4bb7fbb507f98ac6c43c426))
* **dashboard:** exhaust delivery coverage states ([c11caae](https://github.com/ScriptedAlchemy/tracedecay/commit/c11caae1514c937d95a2dcd5b95e3e2fe10cea20))
* **dashboard:** poll while the first index is mounting ([e8e5a3c](https://github.com/ScriptedAlchemy/tracedecay/commit/e8e5a3cd72fd9ca93793eec803810f4adeb45f0d))
* **dashboard:** preserve moving builds and readable relief regions ([663fffe](https://github.com/ScriptedAlchemy/tracedecay/commit/663fffe75c3d989b4365667f678e6497c704ea97))
* **dashboard:** preserve moving builds and readable relief regions ([36ccff8](https://github.com/ScriptedAlchemy/tracedecay/commit/36ccff8cef3da2f54e54c14adf5cbc8b1d347fad))
* **dashboard:** reconcile final lookbook integrations ([1576094](https://github.com/ScriptedAlchemy/tracedecay/commit/157609459f24abaa8a375ba8cf5ccac5e6be9549))
* **dashboard:** reconcile lookbook feature contracts ([9ed3058](https://github.com/ScriptedAlchemy/tracedecay/commit/9ed305827d6dc321f7077a25811d98122e166daf))
* **dashboard:** reflow Costs aperture and keep query register visible ([4bc6c11](https://github.com/ScriptedAlchemy/tracedecay/commit/4bc6c11d43f18f6809ee90d24e790ef718e97b08))
* **dashboard:** unify shared evidence grade contracts ([da00b45](https://github.com/ScriptedAlchemy/tracedecay/commit/da00b4587d9937ae18e92bf3b6d8fb4984a04cad))
* **delivery:** keep unmeasured divergence unsupported ([fd0ca95](https://github.com/ScriptedAlchemy/tracedecay/commit/fd0ca95c6b7460f1a3299ac0105cd7fe7ba23f76))
* **delivery:** measure outcome field, stack coincident marks ([39ae360](https://github.com/ScriptedAlchemy/tracedecay/commit/39ae360edf17fc39bd3c7cbe2b54482a2bdf853b))
* **delivery:** pass inbox request control without Extension wrap ([6e276b2](https://github.com/ScriptedAlchemy/tracedecay/commit/6e276b29355a3b526ff906bced03e2365a9bfec0))
* **delivery:** preserve Denied proximity and skip shared-code promotion ([de4d320](https://github.com/ScriptedAlchemy/tracedecay/commit/de4d32076f7338a12ea8b4b4411aa962c88a2dc5))
* **delivery:** preserve partial and stale proximity coverage ([e11552c](https://github.com/ScriptedAlchemy/tracedecay/commit/e11552c20df844bd50a7655a3b60862554465ca3))
* **delivery:** preserve proximity decode failures ([d1586e4](https://github.com/ScriptedAlchemy/tracedecay/commit/d1586e4aebbfb1999ea91ec46efccccc794f99cb))
* **delivery:** preserve proximity decode failures ([ce248a4](https://github.com/ScriptedAlchemy/tracedecay/commit/ce248a41eb7a12058fcfd8523d295f7e70b0a9c7))
* **delivery:** type the all-omitted and not-configured inbox states ([ac0c7a9](https://github.com/ScriptedAlchemy/tracedecay/commit/ac0c7a90f749a6750144056c62f8e0188c11fecc))
* **delivery:** wrap mode tabs at narrow widths ([352988f](https://github.com/ScriptedAlchemy/tracedecay/commit/352988f5be74525c157da3c77d0a1565535c9614))
* **docs:** reserve rustdoc output for the public library ([059070a](https://github.com/ScriptedAlchemy/tracedecay/commit/059070a6010a0f99728275c7714cc5196d79e92e))
* **doctor:** preserve convergence details in text output ([d99cb1b](https://github.com/ScriptedAlchemy/tracedecay/commit/d99cb1b8b3b342a10ec54229b886505985a5f76a))
* **doctor:** preserve convergence details in text output ([cb51bbe](https://github.com/ScriptedAlchemy/tracedecay/commit/cb51bbe7f3a735be4b38f5ef6f8161b76942e285))
* **doctor:** prove daemon and store health from the artifact ([4de82b0](https://github.com/ScriptedAlchemy/tracedecay/commit/4de82b03e728f6d1e3e2ffa6af20a32061ec8818))
* **evals:** default hermetic runs to their own checkout ([d6d7e41](https://github.com/ScriptedAlchemy/tracedecay/commit/d6d7e4118b3d7ce77cf07ad838958fb5d4d939e7))
* **explorer:** clip the lane footer watermark ([c5cf8c8](https://github.com/ScriptedAlchemy/tracedecay/commit/c5cf8c87ed26582a364b317d29d76caa2a82d446))
* **explorer:** keep facet selects inside the aperture at 320px ([5c1e74c](https://github.com/ScriptedAlchemy/tracedecay/commit/5c1e74c0a3b0b896af33f58357b11273ab1b7684))
* **explorer:** report scope refusal in the run register ([5c3aada](https://github.com/ScriptedAlchemy/tracedecay/commit/5c3aadad41c8f378268632007cca17f3f69d9c44))
* **explorer:** stack wrapped lanes, align lane headers, add hover halo ([e67e488](https://github.com/ScriptedAlchemy/tracedecay/commit/e67e48846eb1183497b4089e7aedde42bf8a4107))
* **global-db:** refuse non-final temporal schemas ([d7eb232](https://github.com/ScriptedAlchemy/tracedecay/commit/d7eb232b688a513051d738370690a93cb1ea1c0d))
* **graph-db:** clear tip Clippy and sdk packages reds ([b4c9dcf](https://github.com/ScriptedAlchemy/tracedecay/commit/b4c9dcf6d3742a985bcd54a5ecb32670777d2c5c))
* **hooks:** bound worktree discovery instead of an open git walk ([52e7ae0](https://github.com/ScriptedAlchemy/tracedecay/commit/52e7ae0a8d2ccc32b667740d997f40ceb88a7126))
* **hooks:** bound worktree discovery instead of an open git walk ([97f97d7](https://github.com/ScriptedAlchemy/tracedecay/commit/97f97d7afb297839975ff5e14289f5ba67e552dd))
* **hosts:** give each host its own bundle journal and lock ([9a609b9](https://github.com/ScriptedAlchemy/tracedecay/commit/9a609b92da43a98ebdc5c0af2c4532fc7f86fdf7))
* **hosts:** release advisory writer locks explicitly ([e39201a](https://github.com/ScriptedAlchemy/tracedecay/commit/e39201a0286e73e49655eb4a2be0f0a798535434))
* **hosts:** release advisory writer locks explicitly ([04fdbbd](https://github.com/ScriptedAlchemy/tracedecay/commit/04fdbbd3c19a61f337dfdd4d064e854500d298c4))
* **kiro:** close doctor migration advisory gaps ([8ef8fd0](https://github.com/ScriptedAlchemy/tracedecay/commit/8ef8fd03d38ddcd5a3029221cfebba5ee71525fe))
* **kiro:** emit doctor migration advisories for retired globals ([1da3507](https://github.com/ScriptedAlchemy/tracedecay/commit/1da35073d9855d269cff949c5eca8b1cd552f47d))
* **knowledge:** keep the ledger in view and inspect on pointer movement ([710eca8](https://github.com/ScriptedAlchemy/tracedecay/commit/710eca8baef722373c366314b25c189051174bce))
* **knowledge:** let inspector provenance terms wrap in the bay ([216d450](https://github.com/ScriptedAlchemy/tracedecay/commit/216d4503ceb9f2e478c057409381d4da2d995a86))
* **loom:** meet the touch-target floor on dense rows ([573a27a](https://github.com/ScriptedAlchemy/tracedecay/commit/573a27ad8d58ae05a7821607478562a7b15c34ee))
* **loom:** reveal nothing past a dated playback cursor ([00e5f6e](https://github.com/ScriptedAlchemy/tracedecay/commit/00e5f6e8d206eb3dd03027f1b4f08c5c47348f69))
* **lsp:** bound rustup probes and gate them on rustup &gt;= 1.28.1 ([b919b06](https://github.com/ScriptedAlchemy/tracedecay/commit/b919b06f93d568bb04edf23725b6dc5899c9c3fb))
* **lsp:** clear a recorded launch refusal on the next successful probe ([3f9f260](https://github.com/ScriptedAlchemy/tracedecay/commit/3f9f26072ef1491ee60b9992eb1ddaecfb05c733))
* **lsp:** evict a retained launch its refresh could not start ([e4ab7c7](https://github.com/ScriptedAlchemy/tracedecay/commit/e4ab7c7f7a48c13deb8fd47c6a41f046fde11a15))
* **lsp:** keep prewarm cargo and failed probes install-free ([16d16e4](https://github.com/ScriptedAlchemy/tracedecay/commit/16d16e4ba8c8a1e162309f35355de3777a8e0192))
* **lsp:** record failed admission probes as unavailable ([f52e65a](https://github.com/ScriptedAlchemy/tracedecay/commit/f52e65a734da8636111718ae8ef3a5ab792c8178))
* **lsp:** resolve the analyzer launch per workspace root ([8d851bc](https://github.com/ScriptedAlchemy/tracedecay/commit/8d851bc800fe6958de1dac75458e29c8b7eb784a))
* **lsp:** run compile-diagnostics cargo with RUSTUP_AUTO_INSTALL=0 ([b4e912d](https://github.com/ScriptedAlchemy/tracedecay/commit/b4e912d1417f8802ffb19c9eb2b52ddc833fbfca))
* **mcp:** assert retired clone-lane opaque reasons gone ([2961427](https://github.com/ScriptedAlchemy/tracedecay/commit/2961427c968102d0ed34c0fda15865d9039a35da))
* **mcp:** backtick proximity kinds in delivery adapter doc ([f3b1d77](https://github.com/ScriptedAlchemy/tracedecay/commit/f3b1d7781c7244f52727f86671ba5386e8b3ca09))
* **mcp:** bound initialize discovery on one parent deadline ([49d7f64](https://github.com/ScriptedAlchemy/tracedecay/commit/49d7f6460b287f6e4fc4211420827b703885f0b3))
* **mcp:** bound initialize discovery on one parent deadline ([20cc517](https://github.com/ScriptedAlchemy/tracedecay/commit/20cc517a0f0b78ebf6ab06e085f9229c9f6a5223))
* **mcp:** fail Hermes hook captures on skipped sources ([f27f919](https://github.com/ScriptedAlchemy/tracedecay/commit/f27f919e6fc0ef170aaf1da6e9b5de7057b36958))
* **mcp:** keep injected agent context on summaries ([a7a3a7e](https://github.com/ScriptedAlchemy/tracedecay/commit/a7a3a7ec9e28580899f2c94566bc6930e9f85151))
* **mcp:** pin demand unavailable causes at host wire ([9e711e4](https://github.com/ScriptedAlchemy/tracedecay/commit/9e711e4b4f0f471496e9c0a233649987f7959962))
* **mcp:** render schema resource from admitted DDL ([cb2b432](https://github.com/ScriptedAlchemy/tracedecay/commit/cb2b4321b6606bd317b9e5f572dac598ff9b382e))
* **mcp:** restore status ingest and schema catalog contracts ([e9e186a](https://github.com/ScriptedAlchemy/tracedecay/commit/e9e186ade069f5f6dbe2e800a9c6d5bfc319a730))
* **mcp:** route missing clone lanes through the reason enum ([b67c0bc](https://github.com/ScriptedAlchemy/tracedecay/commit/b67c0bc3966bad56f00fd5fdbb890123e62a4f13))
* **mcp:** unify clone lane unavailable wire protocol ([0872941](https://github.com/ScriptedAlchemy/tracedecay/commit/0872941abf21c64c6b40fc5c56fd39fdef2b2e8b))
* **memory:** mark transport barrier content as feature-bound ([417831a](https://github.com/ScriptedAlchemy/tracedecay/commit/417831a1742f85d63d22892ca543094c3c611757))
* **observatory:** cluster crowded timeline reads and pin the inspector ([68d480b](https://github.com/ScriptedAlchemy/tracedecay/commit/68d480b61e4e6419890c9694d0b93c05a0b144b7))
* **private-fs:** match rename contract to null-root payload ([30f07e8](https://github.com/ScriptedAlchemy/tracedecay/commit/30f07e874b0b08876c1d88cc6fe10b851f074b7c))
* **query:** cancel candidate work at bounded batch checkpoints ([e221b91](https://github.com/ScriptedAlchemy/tracedecay/commit/e221b911d32e725f94915d2f4f5f958decd84012))
* **query:** preserve callable and rebuild cancellation ([2aff0f6](https://github.com/ScriptedAlchemy/tracedecay/commit/2aff0f6f6f702497bc4e5b073fe153b246632234))
* **query:** stamp serving gen on in-memory projection rows ([a5b06f4](https://github.com/ScriptedAlchemy/tracedecay/commit/a5b06f47540aff778d1cff844eb8f32470e24b68))
* **query:** stamp serving gen on in-memory projection rows ([207d6ad](https://github.com/ScriptedAlchemy/tracedecay/commit/207d6ad0c1c92eefad59615c7cd68084af183f47))
* **redesign:** clear integrated compile errors ([7cbbe7d](https://github.com/ScriptedAlchemy/tracedecay/commit/7cbbe7d47748d0c9a1ac0ab4dfb1519d7e5b5a2a))
* **redesign:** close outstanding review findings ([878ae3e](https://github.com/ScriptedAlchemy/tracedecay/commit/878ae3ee5524955ba37e8500b69c1c1b10bc23d1))
* **release:** stop beta releases bumping the SDK ([46d9e1e](https://github.com/ScriptedAlchemy/tracedecay/commit/46d9e1e80f726ed43db37c99f90949d19d09714a))
* **review:** close remaining scheduler and dashboard findings ([d4faefb](https://github.com/ScriptedAlchemy/tracedecay/commit/d4faefbfa7e5716a1d255b15172c0d90a87605d3))
* **review:** close remaining scheduler and dashboard findings ([2b166c5](https://github.com/ScriptedAlchemy/tracedecay/commit/2b166c5715fa8600b849282be37f92925ef121da))
* **review:** close remaining scheduler and dashboard findings ([8467dbc](https://github.com/ScriptedAlchemy/tracedecay/commit/8467dbc0c0aba40ab7107051c810bb5eed11d9a9))
* **sdk:** regenerate TS ops for similar wire aliases ([0c45808](https://github.com/ScriptedAlchemy/tracedecay/commit/0c4580867bc7b8b13e5a8f5fd61e21c228851f39))
* **sdk:** regenerate TS ops for similar wire aliases ([60f535a](https://github.com/ScriptedAlchemy/tracedecay/commit/60f535a36db971aa089726df4c24ef3ccf44c495))
* **search-quality:** derive offline from run evidence ([cf086d0](https://github.com/ScriptedAlchemy/tracedecay/commit/cf086d0315d93dec5a084495f78096a5373e1ee3))
* **session-runtime:** pass profile refresh status into retrieval ([e26fa0c](https://github.com/ScriptedAlchemy/tracedecay/commit/e26fa0c8d8be1624264d529f8152c0466eb24dd6))
* **session-runtime:** refuse RequireFresh without a refresh worker ([630702a](https://github.com/ScriptedAlchemy/tracedecay/commit/630702adb4cfd27890f39c07f3cefdb893fa15a5))
* **session-runtime:** refuse RequireFresh without a refresh worker ([c6a217a](https://github.com/ScriptedAlchemy/tracedecay/commit/c6a217aff8b77e29a8883821ec1d6f032e3b166b))
* **sessions:** do not treat a missing refresh worker as catch-up ([5d6929a](https://github.com/ScriptedAlchemy/tracedecay/commit/5d6929a690502ebd67308e4464a88d205e1dd5ea))
* **sessions:** do not treat a missing refresh worker as catch-up ([c54b94b](https://github.com/ScriptedAlchemy/tracedecay/commit/c54b94b0f280ec42f09c161d4a1e0479803d780c))
* **sessions:** preserve health reads during writes ([5e5453c](https://github.com/ScriptedAlchemy/tracedecay/commit/5e5453ca11ef200d5d6817092100e38269afe97c))
* **sessions:** preserve health reads during writes ([8c1553e](https://github.com/ScriptedAlchemy/tracedecay/commit/8c1553eb3e5d17dcb4423d03a6e4072601e540cb))
* **settings:** guard in-flight writes and keep focus in the edited input ([de613c1](https://github.com/ScriptedAlchemy/tracedecay/commit/de613c19a532b666d2204b4be60f4d24ea534e6a))
* **settings:** keep held reviews visible after their panel closes ([33790c3](https://github.com/ScriptedAlchemy/tracedecay/commit/33790c36cb9143b6ae371a7caa208046d3926388))
* **shell:** let register qualifiers yield below 2xl ([2708dca](https://github.com/ScriptedAlchemy/tracedecay/commit/2708dca37671d391b4857dbbaf718955980e403a))
* **skills:** preserve executable mirror modes ([b55062b](https://github.com/ScriptedAlchemy/tracedecay/commit/b55062b8a1d7ccd9aa42accbadc27972febb4772))
* **sqlite:** bound busy begin below idle lease ([68dd9df](https://github.com/ScriptedAlchemy/tracedecay/commit/68dd9df6cf89d62022fbf5c056246ccc21966eb2))
* **sqlite:** wait on idle deadline for busy begin retries ([e317e78](https://github.com/ScriptedAlchemy/tracedecay/commit/e317e787de3a75e38e1d892fa6ca6d933e0b08ba))
* **sqlite:** wait on idle deadline for busy begin retries ([1fa09a7](https://github.com/ScriptedAlchemy/tracedecay/commit/1fa09a72d2b3afb4f2d7de69660445ab3bc02b91))
* **storage:** admit the live dogfood staging shape ([f6b85a8](https://github.com/ScriptedAlchemy/tracedecay/commit/f6b85a89c0e5041cf179e5e599af52fee7a18623))
* **storage:** preserve released project stores without reset ([6948293](https://github.com/ScriptedAlchemy/tracedecay/commit/69482932bade4faae8f3567069ebe0ce8ee735e8))
* **storage:** preserve released project stores without reset ([3c56c62](https://github.com/ScriptedAlchemy/tracedecay/commit/3c56c62063b3984db9d2a340c9fef433404d810d))
* **storage:** time migration chunk headroom on the statement ([d72898b](https://github.com/ScriptedAlchemy/tracedecay/commit/d72898b6ce955e70d761aca120a335b646837b97))
* **test:** gate skip-reason import on test-transport ([045a725](https://github.com/ScriptedAlchemy/tracedecay/commit/045a725479ea89c3b8765cfde8559cd91fcafbba))
* **text-artifact:** charge successor batches from reservation ledger ([5d0874c](https://github.com/ScriptedAlchemy/tracedecay/commit/5d0874c934745b433c04f30d28118dca4b17b74c))
* **tool-sweep:** reject unavailable plain-text resources ([cd99e40](https://github.com/ScriptedAlchemy/tracedecay/commit/cd99e40fea14ab7e02e1ea8edbc8384cf063a586))
* **tool-sweep:** reject unavailable plain-text resources ([ef28e96](https://github.com/ScriptedAlchemy/tracedecay/commit/ef28e969bd63765d0d165a0051836e7da0374776))
* **transport:** clear LCM, proxy, codex, partial, rebuild reds ([7bdc33d](https://github.com/ScriptedAlchemy/tracedecay/commit/7bdc33d3cb1646cc3fc96809485a80398ef5db38))
* **types:** close skip-reason and park identity drift ([11ff972](https://github.com/ScriptedAlchemy/tracedecay/commit/11ff9729af3eebd874f0106ff2fd244080099923))
* **ui-code:** commit cortex contours to coupling ratio ([21e7abc](https://github.com/ScriptedAlchemy/tracedecay/commit/21e7abce249490e4c5ed764565889c91e6349d28))
* **ui-code:** poll real builds and fold crowded cortex ([4c43f3a](https://github.com/ScriptedAlchemy/tracedecay/commit/4c43f3ab2734eed89d5ab447a7479a06b10c6626))
* **ui-code:** poll real builds and fold crowded cortex ([7f7d45c](https://github.com/ScriptedAlchemy/tracedecay/commit/7f7d45cb0942dce77d0ebff686b3a0216b2ecfc2))
* **ui-code:** poll while source verification is active ([e0da20c](https://github.com/ScriptedAlchemy/tracedecay/commit/e0da20c39fba3fd91b30874fb34e3239fe53a77b))
* **ui-code:** refresh all-scope freshness and keep stratum population ([7b50e6a](https://github.com/ScriptedAlchemy/tracedecay/commit/7b50e6a9ce34377a5761737d2bec7c4ada68e6a9))
* **ui-code:** restore space-driven cortex radius ([08d61ae](https://github.com/ScriptedAlchemy/tracedecay/commit/08d61ae6ab22aa1c0cfa60a70d372a9968cb3ce4))
* **work:** fit wide graphs to the field and wrap grade chips ([feb2eb7](https://github.com/ScriptedAlchemy/tracedecay/commit/feb2eb719529cc0e28f5fa5645e456e840de2c0c))
* **workflows:** fit ledger tables inside their bays ([0f11370](https://github.com/ScriptedAlchemy/tracedecay/commit/0f11370344cc3147359db70bab898204836d70a5))
* **workflows:** keep definition facts unclipped in the centre bay ([863e57a](https://github.com/ScriptedAlchemy/tracedecay/commit/863e57aefad6295546136ac414ea7eb0845fb012))
* **work:** replay synthesis before hydrating source context ([5fa23f7](https://github.com/ScriptedAlchemy/tracedecay/commit/5fa23f733795fef98d7a733114b9ef6a36fd3d07))
* **work:** replay synthesis before hydrating source context ([7a39c70](https://github.com/ScriptedAlchemy/tracedecay/commit/7a39c7010c7527ee4c554084aa85de02ff951efd))


### Performance Improvements

* **ci:** avoid process imports for monotonic clock probes ([2a503be](https://github.com/ScriptedAlchemy/tracedecay/commit/2a503be870e73527b533b3ec60acb58815b48e8a))
* **clones:** land parent-delta Arc-share envelope stack ([d9dfca5](https://github.com/ScriptedAlchemy/tracedecay/commit/d9dfca5e0b664bdb889b440811d63db2ae724443))
* **clones:** land parent-delta Arc-share envelope stack ([5fef3cc](https://github.com/ScriptedAlchemy/tracedecay/commit/5fef3cc809bff6a7fd86eac8ba2112056797a75c))
* **clones:** seal reused complement without storing rows ([4d95906](https://github.com/ScriptedAlchemy/tracedecay/commit/4d95906c846c6c73520be24b1020f1b2895d9ae3))
* **code-index:** Arc-share unchanged file pages on carry ([fa64253](https://github.com/ScriptedAlchemy/tracedecay/commit/fa64253948c6db107f39b083a9f6f62a4ee7a3f2))
* **code-index:** Arc-share unchanged file pages on carry ([734cc0d](https://github.com/ScriptedAlchemy/tracedecay/commit/734cc0d2436d9ed47f6b1404eba7b079f8855ab7))
* **code-index:** flat published-generation Arc-share assemble ([fbf0d98](https://github.com/ScriptedAlchemy/tracedecay/commit/fbf0d98a7e7861975d58822a70e27e1bc5859f87))
* **code-index:** flat published-generation Arc-share assemble ([4a1c0e7](https://github.com/ScriptedAlchemy/tracedecay/commit/4a1c0e793926faf2df1ec50f6640192c2b142a6a))
* **code-index:** merge parent deltas in one pass ([8608232](https://github.com/ScriptedAlchemy/tracedecay/commit/8608232f579d155ed15a6a2c6513c793eb584648))
* **code-index:** parent-sealed Arc-share reuse under envelope ([bcae388](https://github.com/ScriptedAlchemy/tracedecay/commit/bcae388243508d99539edb1ad355a1f3ce196509))
* **code-index:** parent-sealed Arc-share reuse under envelope ([6c7d3f3](https://github.com/ScriptedAlchemy/tracedecay/commit/6c7d3f3bd739cc2388fe1b30171915321f4c1ff0))
* **code-index:** seal full_replay as parent-delta digest ([989a5d7](https://github.com/ScriptedAlchemy/tracedecay/commit/989a5d77fa9b586f82b1cf58d51999f0df7ec57b))
* **code-index:** seal full_replay as parent-delta digest ([16ca243](https://github.com/ScriptedAlchemy/tracedecay/commit/16ca2434d1c74644a79cdc7068bb9903c0eadda6))
* **code-index:** seal reused complement without storing rows ([2415b9d](https://github.com/ScriptedAlchemy/tracedecay/commit/2415b9dd9669557068723137403ec47f6a6bbc2e))
* **code-index:** seal reused complement without storing rows ([c6a118c](https://github.com/ScriptedAlchemy/tracedecay/commit/c6a118c6d8e6ca1bf5c3b4af3a9fcb9ee3e686c9))
* **dashboard:** overlap delivery inbox project reads ([672132e](https://github.com/ScriptedAlchemy/tracedecay/commit/672132e566de37b604806b3b96c2c32fbc114bbf))
* **query:** avoid cloning admitted lexical scores twice ([22cd13b](https://github.com/ScriptedAlchemy/tracedecay/commit/22cd13b6fcc8d0ce8d5ea4a326c7c19b4728320b))
* **query:** avoid cloning admitted lexical scores twice ([f78da6b](https://github.com/ScriptedAlchemy/tracedecay/commit/f78da6bc6bdadbd035e55d3a53d1de025ece4dd9))
* **text-artifact:** commit clone-successor pages in batches ([fd500ec](https://github.com/ScriptedAlchemy/tracedecay/commit/fd500ece0292e09fde486980dfe0d1c3a4380b94))


### Reverts

* **sqlite:** drop busy-begin idle-deadline change from lsp lane ([fae97ca](https://github.com/ScriptedAlchemy/tracedecay/commit/fae97ca4429eccec2aa006bbbe0d77377a55feea))

## [0.1.0-beta.39](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.38...v0.1.0-beta.39) (2026-09-17)


### Features

* **dashboard:** adopt V2 night-glass tokens and Archivo display face ([cd99fb7](https://github.com/ScriptedAlchemy/tracedecay/commit/cd99fb7bc62c77f319c9975f8203acc363cdabc9))
* **dashboard:** rebuild shell chrome on the V2 lookbook rail ([153ea00](https://github.com/ScriptedAlchemy/tracedecay/commit/153ea008713d627e030c1aa4944521d3bb9863b9))
* **ui:** add evidence-grade tag and UTC clock formatter ([33f4e3a](https://github.com/ScriptedAlchemy/tracedecay/commit/33f4e3a7f14525bebf4b1926b37967788c1c3482))
* **workflows:** implement the V2 definition lifecycle ledger ([0b59d18](https://github.com/ScriptedAlchemy/tracedecay/commit/0b59d1864c91edb607ce324e150ef102ef65daeb))


### Bug Fixes

* **automation:** store skill usage in per-skill files ([0cb1012](https://github.com/ScriptedAlchemy/tracedecay/commit/0cb1012b6f56abbac1b7fb70b1e6d3939ad28ef9))
* **boundary:** validate at edges and stop re-parsing admitted values ([0620a6c](https://github.com/ScriptedAlchemy/tracedecay/commit/0620a6c2f48e6162253fa322297084e92b10780f))
* **cli:** proceed on reversible work without a human prompt ([3ea6373](https://github.com/ScriptedAlchemy/tracedecay/commit/3ea6373e9b68d77f09f8205eeb88fef9849049c7))
* **code-index:** clear clippy denials in scheduler ([713660a](https://github.com/ScriptedAlchemy/tracedecay/commit/713660acb7bc9465e8bccab83bc5ad61c47cd2d6))
* **code-index:** compile against non-enumerated reuse ([49dc83e](https://github.com/ScriptedAlchemy/tracedecay/commit/49dc83e8fbb47152fb3f4c6ad1ec56c53023c0ff))
* **code-index:** consult the publication park, not a worker bool ([7a383ee](https://github.com/ScriptedAlchemy/tracedecay/commit/7a383ee638e653829294ae5554b1118c9f06f35f))
* **code-index:** contain later chunk panics in the sweep ([2ede030](https://github.com/ScriptedAlchemy/tracedecay/commit/2ede0308cb2c94b7e538ab3f68c096fe84eda413))
* **code-index:** drop removed reused chunk list ([6a5982e](https://github.com/ScriptedAlchemy/tracedecay/commit/6a5982e2446ef7675bb2dd4a310967612605742d))
* **code-index:** drop unreachable admission arm ([626367a](https://github.com/ScriptedAlchemy/tracedecay/commit/626367a409cb72992aabd03d39ccffb411926d52))
* **code-index:** keep activation and caller outcomes truthful ([94485c5](https://github.com/ScriptedAlchemy/tracedecay/commit/94485c5d88adc7e2757779327a991bcb5b8c1419))
* **code-index:** keep chunk verification ordered ([0f6bef7](https://github.com/ScriptedAlchemy/tracedecay/commit/0f6bef7c0d586c328122b5212d2ef0711f70d29b))
* **code-index:** keep restricted re-exports and shared reads truthful ([9b16f30](https://github.com/ScriptedAlchemy/tracedecay/commit/9b16f302b37318215b9536ec5657a941e7033093))
* **code-index:** preserve admitted branch generation wake ([07e827f](https://github.com/ScriptedAlchemy/tracedecay/commit/07e827f737442e36d6368cf3661e3a500c4841e0))
* **code-index:** prove each reused chunk before the seal ([413cc4d](https://github.com/ScriptedAlchemy/tracedecay/commit/413cc4dedb4715260206058ad7d9d3d17565684f))
* **code-index:** read terminal publication park not a local flag ([dd88cb6](https://github.com/ScriptedAlchemy/tracedecay/commit/dd88cb68ff2d00ee7f59ee347b9af8624ea7f54e))
* **code-index:** satisfy clippy on typed freshness reads ([e42c83c](https://github.com/ScriptedAlchemy/tracedecay/commit/e42c83c5ef6ae243af735ccab5db2c9454b8f445))
* **code-index:** stop arc-share seal before a divergent chunk ([376614c](https://github.com/ScriptedAlchemy/tracedecay/commit/376614caf781c0b9f64bec73e170deba56e9ecc8))
* **code-index:** stop repeated roles from sticking to one actor ([b28ea54](https://github.com/ScriptedAlchemy/tracedecay/commit/b28ea54712d5a32cd6010f639d99d2cd6cfc509c))
* **code-index:** use question mark for method owner ([2b02cc2](https://github.com/ScriptedAlchemy/tracedecay/commit/2b02cc2d16f1e9250121125dfa5811afea329108))
* converge retries after crash residue ([1d8f54f](https://github.com/ScriptedAlchemy/tracedecay/commit/1d8f54f479105256216058c6a971b2b385298f0a))
* **dashboard:** drop controls that cannot finish ([bbc60d0](https://github.com/ScriptedAlchemy/tracedecay/commit/bbc60d0b00348310a4bb7fbb507f98ac6c43c426))
* **dashboard:** exhaust delivery coverage states ([c11caae](https://github.com/ScriptedAlchemy/tracedecay/commit/c11caae1514c937d95a2dcd5b95e3e2fe10cea20))
* **dashboard:** poll while the first index is mounting ([e8e5a3c](https://github.com/ScriptedAlchemy/tracedecay/commit/e8e5a3cd72fd9ca93793eec803810f4adeb45f0d))
* **doctor:** prove daemon and store health from the artifact ([4de82b0](https://github.com/ScriptedAlchemy/tracedecay/commit/4de82b03e728f6d1e3e2ffa6af20a32061ec8818))
* **global-db:** refuse non-final temporal schemas ([d7eb232](https://github.com/ScriptedAlchemy/tracedecay/commit/d7eb232b688a513051d738370690a93cb1ea1c0d))
* **hosts:** give each host its own bundle journal and lock ([9a609b9](https://github.com/ScriptedAlchemy/tracedecay/commit/9a609b92da43a98ebdc5c0af2c4532fc7f86fdf7))
* **mcp:** keep injected agent context on summaries ([a7a3a7e](https://github.com/ScriptedAlchemy/tracedecay/commit/a7a3a7ec9e28580899f2c94566bc6930e9f85151))
* **mcp:** render schema resource from admitted DDL ([cb2b432](https://github.com/ScriptedAlchemy/tracedecay/commit/cb2b4321b6606bd317b9e5f572dac598ff9b382e))
* **redesign:** clear integrated compile errors ([7cbbe7d](https://github.com/ScriptedAlchemy/tracedecay/commit/7cbbe7d47748d0c9a1ac0ab4dfb1519d7e5b5a2a))
* **redesign:** close outstanding review findings ([878ae3e](https://github.com/ScriptedAlchemy/tracedecay/commit/878ae3ee5524955ba37e8500b69c1c1b10bc23d1))
* **skills:** preserve executable mirror modes ([b55062b](https://github.com/ScriptedAlchemy/tracedecay/commit/b55062b8a1d7ccd9aa42accbadc27972febb4772))
* **test:** gate skip-reason import on test-transport ([045a725](https://github.com/ScriptedAlchemy/tracedecay/commit/045a725479ea89c3b8765cfde8559cd91fcafbba))
* **types:** close skip-reason and park identity drift ([11ff972](https://github.com/ScriptedAlchemy/tracedecay/commit/11ff9729af3eebd874f0106ff2fd244080099923))
* **ui-code:** commit cortex contours to coupling ratio ([21e7abc](https://github.com/ScriptedAlchemy/tracedecay/commit/21e7abce249490e4c5ed764565889c91e6349d28))


### Performance Improvements

* **dashboard:** overlap delivery inbox project reads ([672132e](https://github.com/ScriptedAlchemy/tracedecay/commit/672132e566de37b604806b3b96c2c32fbc114bbf))

## [0.1.0-beta.38](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.37...v0.1.0-beta.38) (2026-09-16)


### Features

* **code-index:** add positional clone fingerprints ([24730d8](https://github.com/ScriptedAlchemy/tracedecay/commit/24730d81e52dd590de0f75b20b473e44d5a8fb1f))
* **code-index:** add positional clone fingerprints ([e96b6ee](https://github.com/ScriptedAlchemy/tracedecay/commit/e96b6eea372a07ba11c13f571fa24461212dc419))
* **code-index:** find selected block containment ([b36746e](https://github.com/ScriptedAlchemy/tracedecay/commit/b36746e529e55c1a0825a671a8901874818fbaa4))
* **code-index:** find selected block containment ([8a9e2cf](https://github.com/ScriptedAlchemy/tracedecay/commit/8a9e2cf98ab2c108062b821652dbcbade2fc9a9d))
* **code-index:** persist clone rows in lexical artifact ([6e32f65](https://github.com/ScriptedAlchemy/tracedecay/commit/6e32f65a7a1ad3a51f5ac82394934cb458f60758))
* **code-index:** persist clone rows in lexical artifact ([63eb32d](https://github.com/ScriptedAlchemy/tracedecay/commit/63eb32d01e083d5f62891d3f2c8133d6b7bea0b3))
* **code-index:** verify bounded near clones ([#1301](https://github.com/ScriptedAlchemy/tracedecay/issues/1301)) ([4463ea5](https://github.com/ScriptedAlchemy/tracedecay/commit/4463ea54fc18946ba610e5a0aeddeacbfd9359f9))
* **code-index:** verify exact clone payloads on tip ([#1306](https://github.com/ScriptedAlchemy/tracedecay/issues/1306)) ([fa66b3a](https://github.com/ScriptedAlchemy/tracedecay/commit/fa66b3a6b5cc75bd547569b2d74466569aba19ae))
* **code:** expose family and revision comparison reads ([#1326](https://github.com/ScriptedAlchemy/tracedecay/issues/1326)) ([a3c547c](https://github.com/ScriptedAlchemy/tracedecay/commit/a3c547ca98af7a300fa6aa869b5785e39ea8c1c0))
* **dashboard:** add Code view shell ([cabb2cf](https://github.com/ScriptedAlchemy/tracedecay/commit/cabb2cfce518a1031ce1d58ebd9f04779cc309e5))
* **delivery:** add registry-aware pull request inbox ([#1350](https://github.com/ScriptedAlchemy/tracedecay/issues/1350)) ([273d224](https://github.com/ScriptedAlchemy/tracedecay/commit/273d224c9cac4ad8e6138c35df42bae09dbfc5ee))
* **delivery:** admit inbox HTTP proof and proximity attention ([76bf002](https://github.com/ScriptedAlchemy/tracedecay/commit/76bf0025c4c4ad4580b77f982ffafbc93445bb2e))
* **delivery:** join proximity into attention sources ([6893029](https://github.com/ScriptedAlchemy/tracedecay/commit/689302920c6b112152e2a4d4ba68c6340330043e))
* **delivery:** own proximity join on typed server authority ([658b062](https://github.com/ScriptedAlchemy/tracedecay/commit/658b062e4a35a0a986233d1eaf72c26e063e9bc7))
* **delivery:** wire proximity attention into the delivery ui ([0802af2](https://github.com/ScriptedAlchemy/tracedecay/commit/0802af2afd333b86d70ecc399cfad39e4ae57d48))
* **extraction:** emit conservative clone body tokens ([33d51d6](https://github.com/ScriptedAlchemy/tracedecay/commit/33d51d60911a53973fc92c88fd33580b365cfd27))
* **extraction:** emit conservative clone body tokens ([567c766](https://github.com/ScriptedAlchemy/tracedecay/commit/567c76655a7cd8c880ab10860c15932dba876864))
* **extraction:** normalize reliable local binding renames ([a273ca8](https://github.com/ScriptedAlchemy/tracedecay/commit/a273ca838870365f50e766da6c16433d743cf02f))
* **extraction:** normalize reliable local binding renames ([54e90e2](https://github.com/ScriptedAlchemy/tracedecay/commit/54e90e2f11dfe220a9b41476249c9783c5fb1aae))
* **feedback:** mount proximity in loom and work ([#1356](https://github.com/ScriptedAlchemy/tracedecay/issues/1356)) ([5a334ab](https://github.com/ScriptedAlchemy/tracedecay/commit/5a334aba91d139504886ca3d03594a50c79cedcf))
* **mcp:** mount clone-family redundancy on similar catalog ([75651a3](https://github.com/ScriptedAlchemy/tracedecay/commit/75651a3f339c01cf7010de774d77b5692508b2a2))
* **mcp:** mount clone-family redundancy on similar catalog ([4752d48](https://github.com/ScriptedAlchemy/tracedecay/commit/4752d4817729d08c9fbc177d364aa32e73ee43c6))
* **observatory:** report clone-index coverage and budgets ([#1351](https://github.com/ScriptedAlchemy/tracedecay/issues/1351)) ([5a3c26e](https://github.com/ScriptedAlchemy/tracedecay/commit/5a3c26e4a04f576bbac3a0aead15ab493e0e2963))
* **search-quality:** qualify on a paired held-out effect ([881d255](https://github.com/ScriptedAlchemy/tracedecay/commit/881d25579a7b052b249cc1993a296d1b969212e9))
* **search:** improve bounded lexical vocabulary recovery ([651a0dc](https://github.com/ScriptedAlchemy/tracedecay/commit/651a0dcab7774dc25391ef02c04bb3936cb66bc6))
* **search:** recover bounded lexical vocabulary ([fb1310e](https://github.com/ScriptedAlchemy/tracedecay/commit/fb1310e18f9ae3ddde0db8af9f3735b4b6ff7ee9))
* **semantic:** type packaged qualification denials ([29d1c8b](https://github.com/ScriptedAlchemy/tracedecay/commit/29d1c8baa0727fb54d01e5febf1c83a2aaafd804))
* **semantic:** type superseded qualification evidence ([c090fa0](https://github.com/ScriptedAlchemy/tracedecay/commit/c090fa0d744be09f6a49551a39480b7d40a5eb82))
* **similar:** cut over wire to verified digest families ([#1312](https://github.com/ScriptedAlchemy/tracedecay/issues/1312)) ([3430fb3](https://github.com/ScriptedAlchemy/tracedecay/commit/3430fb3cdbc7a67aa4a2c57b8d10975d8b20ccf1))
* **status:** expose semantic qualification state ([a9579cd](https://github.com/ScriptedAlchemy/tracedecay/commit/a9579cd4a2ad91f48cc33ebaa3d18f66bec65903))
* **ui-code:** add Code shell switcher ([ec35eb7](https://github.com/ScriptedAlchemy/tracedecay/commit/ec35eb7f48808e51562ff76a0c0e6ce7f807f0f0))
* **ui-code:** mount Shared Code and Compare views ([#1331](https://github.com/ScriptedAlchemy/tracedecay/issues/1331)) ([44ca1df](https://github.com/ScriptedAlchemy/tracedecay/commit/44ca1dfdf2a695a174aaee7a17adb0da05869ede))


### Bug Fixes

* **analytics:** autocommit detached MCP events ([4fc1439](https://github.com/ScriptedAlchemy/tracedecay/commit/4fc14398f0b1c6050a01f828a9a4d3138595b4b2))
* **application:** delete unused retrieval boot_id helper ([#1318](https://github.com/ScriptedAlchemy/tracedecay/issues/1318)) ([839e9b4](https://github.com/ScriptedAlchemy/tracedecay/commit/839e9b4089b0c6db4cfcf6027da42a8cd910ef73))
* **build:** clear clippy on the second merged PR train ([bcbac20](https://github.com/ScriptedAlchemy/tracedecay/commit/bcbac206bcd8edc671e2e982de9e9d72fea0c778))
* **ci:** align hermes, schema rev, and Windows path tests ([feec3be](https://github.com/ScriptedAlchemy/tracedecay/commit/feec3bef8b7eb6e09b99e6df68f4bd9630bc68e3))
* **ci:** compare indexed PR tracking branches ([6ca4113](https://github.com/ScriptedAlchemy/tracedecay/commit/6ca411340fc9b0fda495f7e5629a3a90ce56eb5d))
* **ci:** drop retired search_quality_suite from partitions ([46200a1](https://github.com/ScriptedAlchemy/tracedecay/commit/46200a1062e4b2f152960fc60391169c76b4366d))
* **ci:** repair documentation, dogfood, and Hawk gates ([ca3dab8](https://github.com/ScriptedAlchemy/tracedecay/commit/ca3dab8df1d3214fab0301a38f2028d29241a9db))
* **ci:** use the configured Hawk production entry point ([1fe860b](https://github.com/ScriptedAlchemy/tracedecay/commit/1fe860bb9055251732b1f31477808e6d488afb95))
* **cli:** honour explicit --project verbatim for registry reads ([3902b36](https://github.com/ScriptedAlchemy/tracedecay/commit/3902b368bdc82349d454175fb33739352a6ccf42))
* **clones:** refuse pre-staging fingerprint files on resume ([573fd74](https://github.com/ScriptedAlchemy/tracedecay/commit/573fd74ebcfd436246667a85df8674451e4f9a0e))
* **code-index-runtime:** clear clippy on the merged PR train ([664e5a7](https://github.com/ScriptedAlchemy/tracedecay/commit/664e5a7200ed1f7b89c62d10c4c356360ec53ebf))
* **code-index-runtime:** clone payload digest through shared Arc ([#1358](https://github.com/ScriptedAlchemy/tracedecay/issues/1358)) ([4cb66e6](https://github.com/ScriptedAlchemy/tracedecay/commit/4cb66e68554d5948f9b8a51db2690abf336430f1))
* **code-index-runtime:** count the clone backfill apart from passes ([aa78e4d](https://github.com/ScriptedAlchemy/tracedecay/commit/aa78e4d82fd0077ccd1a84573d315ef3acde1f56))
* **code-index-runtime:** defer clone backfill until seat matches ([b6aafa5](https://github.com/ScriptedAlchemy/tracedecay/commit/b6aafa5b067cf1ae26de87b609ad716a5a9d73f8))
* **code-index-runtime:** drive the clone backfill on demand after seat ([dcc942b](https://github.com/ScriptedAlchemy/tracedecay/commit/dcc942b89b361cf7a3ab650d80ffa27d3d095662))
* **code-index-runtime:** gate unix-mode artifact-root test to unix ([#1328](https://github.com/ScriptedAlchemy/tracedecay/issues/1328)) ([7cb0aa8](https://github.com/ScriptedAlchemy/tracedecay/commit/7cb0aa881c5b17db37397b99dd84b8b661c41287))
* **code-index-runtime:** keep freshness fresh during clone backfill ([1461c7e](https://github.com/ScriptedAlchemy/tracedecay/commit/1461c7e37ae659b8c3326cf43df1cc71c437fcb3))
* **code-index-runtime:** probe text projection work without waiting ([292a5ef](https://github.com/ScriptedAlchemy/tracedecay/commit/292a5ef7f5047b2737b639d0c7b5ebc9ec13be74))
* **code-index-runtime:** read retained segments under a shared lock ([8c78bdd](https://github.com/ScriptedAlchemy/tracedecay/commit/8c78bddae63f07c74d61d544a654139e95a8cd3e))
* **code-index-runtime:** read retained segments under a shared lock ([e0c0c81](https://github.com/ScriptedAlchemy/tracedecay/commit/e0c0c81452cd970a9ae8231045690bcff217e6e7))
* **code-index-runtime:** require lane coverage for freshness ready ([#1349](https://github.com/ScriptedAlchemy/tracedecay/issues/1349)) ([8ad9caf](https://github.com/ScriptedAlchemy/tracedecay/commit/8ad9cafd73c332a9a3031b22d8c4185df8c65f25))
* **code-index-runtime:** run the clone backfill outside the pass guard ([5cc401a](https://github.com/ScriptedAlchemy/tracedecay/commit/5cc401a1df0601672ef6d70ed4e6c20e0f1edaca))
* **code-index-runtime:** seat before clone backfill; share owners-ready ([#1103](https://github.com/ScriptedAlchemy/tracedecay/issues/1103)) ([0dbf47e](https://github.com/ScriptedAlchemy/tracedecay/commit/0dbf47e9e41493e31a9a627a4edf606b08b66908))
* **code-index-runtime:** seat the graph before the clone backfill ([ef6fb44](https://github.com/ScriptedAlchemy/tracedecay/commit/ef6fb4422f574f97990427bb0d53c1ae655aefab))
* **code-index-runtime:** share owners-ready for seat and replay ([05bd656](https://github.com/ScriptedAlchemy/tracedecay/commit/05bd656972ef2b4476efe61982c6286f218816b3))
* **code-index-runtime:** wake clone backfill after the seat ([06e318f](https://github.com/ScriptedAlchemy/tracedecay/commit/06e318f4c7ccc4242c245b3b9258bdd899017b8f))
* **code-index-runtime:** wake deferred mount after root insert ([d9488c8](https://github.com/ScriptedAlchemy/tracedecay/commit/d9488c8aff0dd2b90dddd2254f907c1d8a321786))
* **code-index:** admit queries during clone backfill ([2e6e6cd](https://github.com/ScriptedAlchemy/tracedecay/commit/2e6e6cdec3e9f348ab97fb5b0542395eb446ac1c))
* **code-index:** admit via typed convergence park ([a1c9fca](https://github.com/ScriptedAlchemy/tracedecay/commit/a1c9fca3fd80abad648519adf51582f0c4200dc3))
* **code-index:** bind and bound clone artifact reads ([d70ed1a](https://github.com/ScriptedAlchemy/tracedecay/commit/d70ed1ae2d035e7bb376c5568b7cfb33072d85c3))
* **code-index:** bind and bound clone artifact reads ([86f66e5](https://github.com/ScriptedAlchemy/tracedecay/commit/86f66e5957711343935a3204ba55d980f926b9be))
* **code-index:** bound segment reclamation ([b58e643](https://github.com/ScriptedAlchemy/tracedecay/commit/b58e64387565a0cfcdcf45b7a4ff88328c14f9d6))
* **code-index:** bound segment reclamation ([de94114](https://github.com/ScriptedAlchemy/tracedecay/commit/de94114199d0c60fab07fc8a705cf5f9c04bc3fd))
* **code-index:** box the non-canonical clone order detail ([f6619c2](https://github.com/ScriptedAlchemy/tracedecay/commit/f6619c2296daf629f3eba65a0ece1a218d98c3c8))
* **code-index:** carry the publication fence into the mint closure ([d0c8e7b](https://github.com/ScriptedAlchemy/tracedecay/commit/d0c8e7b39352712d53de9756922bc4424900dbe6))
* **code-index:** collapse clone-body payload validate if ([95b7a54](https://github.com/ScriptedAlchemy/tracedecay/commit/95b7a543b126e92f20c8a2f95f65f1ed0915c984))
* **code-index:** collapse clone-body payload validate if ([a62b5d7](https://github.com/ScriptedAlchemy/tracedecay/commit/a62b5d7507b5cd11219f6ad5e462a15319d247a7))
* **code-index:** complete restartable clone successor ([7a6192a](https://github.com/ScriptedAlchemy/tracedecay/commit/7a6192aa9059558c273e1b6869e3be10eb5579a3))
* **code-index:** complete restartable clone successor ([d160a82](https://github.com/ScriptedAlchemy/tracedecay/commit/d160a829dd83dcb2e6108775dc04e9621957e9f0))
* **code-index:** deduplicate admission test imports ([92e44cc](https://github.com/ScriptedAlchemy/tracedecay/commit/92e44cc09ab997c686d5a5a41a0fd664582f704e))
* **code-index:** durable Arc-share lineage and reused seal ([132b6cd](https://github.com/ScriptedAlchemy/tracedecay/commit/132b6cd99880d7ba37079761576deab51574e125))
* **code-index:** emit current lexical artifact rows ([#1320](https://github.com/ScriptedAlchemy/tracedecay/issues/1320)) ([1973cac](https://github.com/ScriptedAlchemy/tracedecay/commit/1973cac414ada1275183e6212425fd22f7ac846d))
* **code-index:** fail closed on query reconcile admission ([b955793](https://github.com/ScriptedAlchemy/tracedecay/commit/b955793fc64b137cb80861603a4bbdcff5d6bb18))
* **code-index:** hold graph cursor generations until the cursor expires ([#1333](https://github.com/ScriptedAlchemy/tracedecay/issues/1333)) ([84b84cb](https://github.com/ScriptedAlchemy/tracedecay/commit/84b84cb736ff0542c33d30800c57219675d07c01))
* **code-index:** keep pool failures out of identity_validation ([5ff0ebb](https://github.com/ScriptedAlchemy/tracedecay/commit/5ff0ebb56726a827c8a0856f60dade90e56f6882))
* **code-index:** keep reused_chunks as u64 through cadence ([7ab493e](https://github.com/ScriptedAlchemy/tracedecay/commit/7ab493ecce3e35c1fe7512a2059ccd916f86a122))
* **code-index:** keep the deadline live past the similar permit ([abd9d51](https://github.com/ScriptedAlchemy/tracedecay/commit/abd9d516b1eceb5d77d74fc317360af61ccd4890))
* **code-index:** map DomainError to 1:1 reason codes ([584fb80](https://github.com/ScriptedAlchemy/tracedecay/commit/584fb80eac65feae34afa2bece678ab02b69fc69))
* **code-index:** park corrupt publication authority without retry ([#1352](https://github.com/ScriptedAlchemy/tracedecay/issues/1352)) ([#1360](https://github.com/ScriptedAlchemy/tracedecay/issues/1360)) ([1a6ca40](https://github.com/ScriptedAlchemy/tracedecay/commit/1a6ca405984b235d8d36fdbd68eebaad6a7cb417))
* **code-index:** preserve complete demand after graph recovery ([f9d9f2a](https://github.com/ScriptedAlchemy/tracedecay/commit/f9d9f2ab53af0afc2f0989e16187751e04dfcb25))
* **code-index:** preserve typed causes after tip rebase ([ec15f93](https://github.com/ScriptedAlchemy/tracedecay/commit/ec15f932d85a1e510a42f3438f4dd578caea8665))
* **code-index:** propagate release errors and clear encoded bytes ([7f231d4](https://github.com/ScriptedAlchemy/tracedecay/commit/7f231d49adb148e723fdf2420257e4b6cf181363))
* **code-index:** prove reused complement before accepting seal ([f84f494](https://github.com/ScriptedAlchemy/tracedecay/commit/f84f49414f13bbb7720e7a4c05d39f8fe6fc64a3))
* **code-index:** publish Ready after owner install ([fe49b2b](https://github.com/ScriptedAlchemy/tracedecay/commit/fe49b2bc8df35acee4d524d9d376e53cc6cf6467))
* **code-index:** publish Ready after owner install ([02c1d94](https://github.com/ScriptedAlchemy/tracedecay/commit/02c1d94d1b8cb35dd5de5b0c9203c0ddbf73b7ae))
* **code-index:** refuse exact reads with no wait budget at once ([3557792](https://github.com/ScriptedAlchemy/tracedecay/commit/3557792a9563697111e8eafcb8e8f558ae26f90b))
* **code-index:** require reembed rows on profile replay ([2a68b3e](https://github.com/ScriptedAlchemy/tracedecay/commit/2a68b3e40d8c81be512f7be02b8289e6cbf669ee))
* **code-index:** restore Arc-share seals without live parent ([bbff983](https://github.com/ScriptedAlchemy/tracedecay/commit/bbff98322106e59c8f8031d6eaad8f77887a7309))
* **code-index:** restore nested admission fix lost in integration ([7586101](https://github.com/ScriptedAlchemy/tracedecay/commit/758610142dd27501c104f00e1136402c761e5443))
* **code-index:** restore nested admission fix lost in integration ([76a8e78](https://github.com/ScriptedAlchemy/tracedecay/commit/76a8e78384b21dfbc39b4703c91ce8450e440fca))
* **code-index:** retire sealed revision 11 for parent-delta seals ([c2d6438](https://github.com/ScriptedAlchemy/tracedecay/commit/c2d6438624dd66a99408aaaa6175d030e393e654))
* **code-index:** retire sealed revision 11 for parent-delta seals ([e358627](https://github.com/ScriptedAlchemy/tracedecay/commit/e358627c60892841716dc1da6721f0ef4966351d))
* **code-index:** retry and authenticate clone successors ([80aa177](https://github.com/ScriptedAlchemy/tracedecay/commit/80aa17748fb9319215454fb503f3ec25f2603253))
* **code-index:** return terminal sync admission ([2d741c1](https://github.com/ScriptedAlchemy/tracedecay/commit/2d741c17e4e48796ffd13e66a8c4c7e9f803c3a6))
* **code-index:** serialize fresh graph after text ([ea3b49d](https://github.com/ScriptedAlchemy/tracedecay/commit/ea3b49d2a4880b2494461ae45522a3eb50566ac4))
* **code-index:** tolerate poisoned test cache lock ([#1308](https://github.com/ScriptedAlchemy/tracedecay/issues/1308)) ([08d122c](https://github.com/ScriptedAlchemy/tracedecay/commit/08d122ccff1d8dbb14e944273127780390ba875d))
* **code-index:** type NonCanonical causes with reason codes ([d039bee](https://github.com/ScriptedAlchemy/tracedecay/commit/d039bee8928ffa5d73cf2eb73672825b24087ddc))
* **code-index:** type NonCanonical causes with reason codes ([db94991](https://github.com/ScriptedAlchemy/tracedecay/commit/db94991ce205f443cd7e02a1f238c42d55c7cfc1))
* **code-index:** wait for a held scheduler on exact reads ([554e3f4](https://github.com/ScriptedAlchemy/tracedecay/commit/554e3f41a406fc1b36579d08d6f3e9f5252fac55))
* **code-index:** wait for the execution permit within the deadline ([5686e9d](https://github.com/ScriptedAlchemy/tracedecay/commit/5686e9da75a3f25a9ab9336dba399e38cbbefdab))
* **code-index:** yield background-cpu units around chunk fan-outs ([3c311c7](https://github.com/ScriptedAlchemy/tracedecay/commit/3c311c7865dbab6fc65dc665c0fe8491090e7ed3))
* **code-index:** yield background-cpu units around chunk fan-outs ([f81df3b](https://github.com/ScriptedAlchemy/tracedecay/commit/f81df3b34f6588035a0043560fad0fd95a9e3d75))
* **contracts:** alias similar/redundancy legacy wire schemas ([dfdd8d6](https://github.com/ScriptedAlchemy/tracedecay/commit/dfdd8d6010fa295bb8c0d499e3fdadf68624c773))
* **contracts:** represent similar protocol via revision range ([a402f9f](https://github.com/ScriptedAlchemy/tracedecay/commit/a402f9f59b77df9b82e9ab33a4db7cad8d138bec))
* **daemon:** drop English graph-publication retry matchers ([f60afb1](https://github.com/ScriptedAlchemy/tracedecay/commit/f60afb1ad91fa319181e9f4f0746021db556e355))
* **daemon:** publish primitive reads before full owners ([1c7e47b](https://github.com/ScriptedAlchemy/tracedecay/commit/1c7e47bfa537227e12819b80a8fcbca363f36570))
* **daemon:** share one discovery deadline per initialize request ([5e4ee66](https://github.com/ScriptedAlchemy/tracedecay/commit/5e4ee66d600b9b28cd44ddbb6e3589f3ca87bb38))
* **daemon:** share one discovery deadline per initialize request ([be7efa2](https://github.com/ScriptedAlchemy/tracedecay/commit/be7efa2b550abe6d5385eca89f3ad41583172596))
* **daemon:** type journey transport retry reasons ([58e85f6](https://github.com/ScriptedAlchemy/tracedecay/commit/58e85f651ea794ef14b52a437fd8be796b451c3f))
* **daemon:** type the resolved-scope error in the dashboard test runtime ([5121cd4](https://github.com/ScriptedAlchemy/tracedecay/commit/5121cd4469d24b6b6d4e98cf1f12a8a79dd95bfd))
* **daemon:** validate wire ops before label; keep resolved scope ([007b270](https://github.com/ScriptedAlchemy/tracedecay/commit/007b2707ebccde94e35223e380c29c614661fdd7))
* **dashboard-api:** name noncurrent freshness states ([20d2c01](https://github.com/ScriptedAlchemy/tracedecay/commit/20d2c01b1c88aac179b56d6d982a6f4ada07e734))
* **dashboard-api:** name noncurrent freshness states ([4bc30a7](https://github.com/ScriptedAlchemy/tracedecay/commit/4bc30a73477bed2dd2bbeacc891c2038cde9b288))
* **dashboard-api:** require request control through one extractor ([11775a4](https://github.com/ScriptedAlchemy/tracedecay/commit/11775a42143ea444bb58d9c13f03fff21ff30a8b))
* **dashboard:** authorize embedded graph search and neighbors ([#1347](https://github.com/ScriptedAlchemy/tracedecay/issues/1347)) ([8884781](https://github.com/ScriptedAlchemy/tracedecay/commit/88847819063e508c703fe58911b7ce3ac9ce3c9d))
* **dashboard:** preserve moving builds and readable relief regions ([663fffe](https://github.com/ScriptedAlchemy/tracedecay/commit/663fffe75c3d989b4365667f678e6497c704ea97))
* **dashboard:** preserve moving builds and readable relief regions ([36ccff8](https://github.com/ScriptedAlchemy/tracedecay/commit/36ccff8cef3da2f54e54c14adf5cbc8b1d347fad))
* **delivery:** keep unmeasured divergence unsupported ([fd0ca95](https://github.com/ScriptedAlchemy/tracedecay/commit/fd0ca95c6b7460f1a3299ac0105cd7fe7ba23f76))
* **delivery:** pass inbox request control without Extension wrap ([6e276b2](https://github.com/ScriptedAlchemy/tracedecay/commit/6e276b29355a3b526ff906bced03e2365a9bfec0))
* **delivery:** preserve Denied proximity and skip shared-code promotion ([de4d320](https://github.com/ScriptedAlchemy/tracedecay/commit/de4d32076f7338a12ea8b4b4411aa962c88a2dc5))
* **delivery:** preserve partial and stale proximity coverage ([e11552c](https://github.com/ScriptedAlchemy/tracedecay/commit/e11552c20df844bd50a7655a3b60862554465ca3))
* **docs:** reserve rustdoc output for the public library ([059070a](https://github.com/ScriptedAlchemy/tracedecay/commit/059070a6010a0f99728275c7714cc5196d79e92e))
* **doctor:** preserve convergence details in text output ([d99cb1b](https://github.com/ScriptedAlchemy/tracedecay/commit/d99cb1b8b3b342a10ec54229b886505985a5f76a))
* **doctor:** preserve convergence details in text output ([cb51bbe](https://github.com/ScriptedAlchemy/tracedecay/commit/cb51bbe7f3a735be4b38f5ef6f8161b76942e285))
* **git:** revalidate retained worktree topology ([63d21c3](https://github.com/ScriptedAlchemy/tracedecay/commit/63d21c317cb3541aa9c63ee7b46a18d62cf439ba))
* **git:** unignore tracked superpowers plans ([fd2d8f1](https://github.com/ScriptedAlchemy/tracedecay/commit/fd2d8f1aae3160e05441734783e037305d3c2901))
* **git:** unignore tracked superpowers plans ([32c2367](https://github.com/ScriptedAlchemy/tracedecay/commit/32c236705c7e659920709066bc4dc7839fb622db))
* **global-db:** admit protected projection twins ([#1325](https://github.com/ScriptedAlchemy/tracedecay/issues/1325)) ([4669815](https://github.com/ScriptedAlchemy/tracedecay/commit/46698151afab1a4bcf954027783809d7d7a7a2fe))
* **graph-db:** authorize staging release from receipt without proof ([db2ada2](https://github.com/ScriptedAlchemy/tracedecay/commit/db2ada253038a40b6bd69275dba4d0ed9e06ab83))
* **graph-db:** bound sealed-row release off whole-generation recovery ([7cd6014](https://github.com/ScriptedAlchemy/tracedecay/commit/7cd6014b6911ff666e8773a310435cd8b9815906))
* **graph-db:** deny pre-proof sealed receipts for staging release ([5b00519](https://github.com/ScriptedAlchemy/tracedecay/commit/5b005197d91425402c883c777f1e64b8b405e5aa))
* **hooks:** bound temporary workspace discovery ([12e1ac4](https://github.com/ScriptedAlchemy/tracedecay/commit/12e1ac409e5f6871e1106638ffdc61727b7c79ec))
* **hooks:** drop PR numbers from temp-root fail-closed comment ([abdd274](https://github.com/ScriptedAlchemy/tracedecay/commit/abdd274fe75535d29001d299ca5f1f416f82a320))
* **hooks:** fail closed on unusable temp roots ([6a142c2](https://github.com/ScriptedAlchemy/tracedecay/commit/6a142c2a64424c62a6f77393a24c93cb8ebd9934))
* **hooks:** fail closed on unusable temp roots ([665d59e](https://github.com/ScriptedAlchemy/tracedecay/commit/665d59e3608457993f74072baf1938b4365c0a2a))
* **hooks:** fail closed when temp root identity is unavailable ([64225db](https://github.com/ScriptedAlchemy/tracedecay/commit/64225db1b6fdf0c3293af38ec27cbda388bd96dd))
* **hooks:** inject temp roots without process env ([efdee6e](https://github.com/ScriptedAlchemy/tracedecay/commit/efdee6efbe942ce6007acf0c5a37c1c81cb85fe6))
* **hooks:** inject temp roots without process env ([cf534a3](https://github.com/ScriptedAlchemy/tracedecay/commit/cf534a34497638cfecd4d50326a3ece8b1245fa0))
* **hooks:** preserve deferred Cursor ingest ([2f33e31](https://github.com/ScriptedAlchemy/tracedecay/commit/2f33e314bfc8ffa961c69dc9ec6a4a60f7421402))
* **hooks:** refuse temp-root git worktrees as project roots ([dd8e56d](https://github.com/ScriptedAlchemy/tracedecay/commit/dd8e56dbf171afc91c74ad1e331bf6c184365bbc))
* **hooks:** refuse temp-root git worktrees as project roots ([1326a9e](https://github.com/ScriptedAlchemy/tracedecay/commit/1326a9eee14e55f26b536e20971adb108f27343a))
* **hosts:** finish Kiro steering migration advisory ([#1409](https://github.com/ScriptedAlchemy/tracedecay/issues/1409)) ([#1415](https://github.com/ScriptedAlchemy/tracedecay/issues/1415)) ([d2c9294](https://github.com/ScriptedAlchemy/tracedecay/commit/d2c9294089abc052558a9d9adb0a4fabe3ed22ae))
* **kimi:** cite MCP evidence on installer mcp.json ([3f9b588](https://github.com/ScriptedAlchemy/tracedecay/commit/3f9b588d38bbe640868fef60063ef5d7e3551987))
* **kiro:** align doctor with canonical MCP install ([a0fef96](https://github.com/ScriptedAlchemy/tracedecay/commit/a0fef962cd0d298e00dec075c60c678c57334325))
* **kiro:** close doctor migration advisory gaps ([8ef8fd0](https://github.com/ScriptedAlchemy/tracedecay/commit/8ef8fd03d38ddcd5a3029221cfebba5ee71525fe))
* **kiro:** emit doctor migration advisories for retired globals ([1da3507](https://github.com/ScriptedAlchemy/tracedecay/commit/1da35073d9855d269cff949c5eca8b1cd552f47d))
* **lsp:** bound rustup probes and gate them on rustup &gt;= 1.28.1 ([b919b06](https://github.com/ScriptedAlchemy/tracedecay/commit/b919b06f93d568bb04edf23725b6dc5899c9c3fb))
* **lsp:** clear a recorded launch refusal on the next successful probe ([3f9f260](https://github.com/ScriptedAlchemy/tracedecay/commit/3f9f26072ef1491ee60b9992eb1ddaecfb05c733))
* **lsp:** evict a retained launch its refresh could not start ([e4ab7c7](https://github.com/ScriptedAlchemy/tracedecay/commit/e4ab7c7f7a48c13deb8fd47c6a41f046fde11a15))
* **lsp:** keep prewarm cargo and failed probes install-free ([16d16e4](https://github.com/ScriptedAlchemy/tracedecay/commit/16d16e4ba8c8a1e162309f35355de3777a8e0192))
* **lsp:** record failed admission probes as unavailable ([f52e65a](https://github.com/ScriptedAlchemy/tracedecay/commit/f52e65a734da8636111718ae8ef3a5ab792c8178))
* **lsp:** resolve analyzer launch without rustup toolchain installs ([bb4a0c3](https://github.com/ScriptedAlchemy/tracedecay/commit/bb4a0c34c7b8bd4365fbd77bdab120486413f27e))
* **lsp:** resolve the analyzer launch per workspace root ([8d851bc](https://github.com/ScriptedAlchemy/tracedecay/commit/8d851bc800fe6958de1dac75458e29c8b7eb784a))
* **lsp:** run compile-diagnostics cargo with RUSTUP_AUTO_INSTALL=0 ([b4e912d](https://github.com/ScriptedAlchemy/tracedecay/commit/b4e912d1417f8802ffb19c9eb2b52ddc833fbfca))
* **maintenance:** continue capped segment reclamation ([d666c4f](https://github.com/ScriptedAlchemy/tracedecay/commit/d666c4f141b4ddb133800943a150d587dc0cdf00))
* **maintenance:** yield during store telemetry ([c9a59d6](https://github.com/ScriptedAlchemy/tracedecay/commit/c9a59d66875cea8658fd45ed684382eb84f3e3cd))
* **mcp:** abandon dispatch when a cancel finds no registration ([4f38321](https://github.com/ScriptedAlchemy/tracedecay/commit/4f38321a22d595753aec9176461279cc7f08024b))
* **mcp:** advertise format on tracedecay_redundancy ([#1337](https://github.com/ScriptedAlchemy/tracedecay/issues/1337)) ([c02cd64](https://github.com/ScriptedAlchemy/tracedecay/commit/c02cd643e884af7aaa53c87e029ca0cffd2ef0a2))
* **mcp:** advertise registry tools on projectless tools/list ([5bc2652](https://github.com/ScriptedAlchemy/tracedecay/commit/5bc265220e26737c7abbc5ec75d2f070c8f6a381))
* **mcp:** answer registry reads without an active project ([0a89fc0](https://github.com/ScriptedAlchemy/tracedecay/commit/0a89fc02acca2f7a33fa8d5f9ceb713cc5d1875b))
* **mcp:** assert retired clone-lane opaque reasons gone ([2961427](https://github.com/ScriptedAlchemy/tracedecay/commit/2961427c968102d0ed34c0fda15865d9039a35da))
* **mcp:** cancel tool dispatch during route resolution ([5227dbd](https://github.com/ScriptedAlchemy/tracedecay/commit/5227dbd7295c3cc237ace6dc91e9c28971b0316e))
* **mcp:** drop clone tools from graph query waiters ([345a299](https://github.com/ScriptedAlchemy/tracedecay/commit/345a299b9974d32a825682ccf9a9275c452dec36))
* **mcp:** fail Hermes hook captures on skipped sources ([f27f919](https://github.com/ScriptedAlchemy/tracedecay/commit/f27f919e6fc0ef170aaf1da6e9b5de7057b36958))
* **mcp:** keep transport cancel before route dispatch ([fc2bac0](https://github.com/ScriptedAlchemy/tracedecay/commit/fc2bac0ba2136d1a5cf8e2d6fc814771320a2dda))
* **mcp:** pin demand unavailable causes at host wire ([9e711e4](https://github.com/ScriptedAlchemy/tracedecay/commit/9e711e4b4f0f471496e9c0a233649987f7959962))
* **mcp:** preserve cancellation through route resolution ([a0a86c3](https://github.com/ScriptedAlchemy/tracedecay/commit/a0a86c3b4f9f6ba893d45bc555e72f30f369ebad))
* **mcp:** preserve similarity unavailable reasons ([#1357](https://github.com/ScriptedAlchemy/tracedecay/issues/1357)) ([b70f6b0](https://github.com/ScriptedAlchemy/tracedecay/commit/b70f6b08a18318105756c426885b738859cfad23))
* **mcp:** route missing clone lanes through the reason enum ([b67c0bc](https://github.com/ScriptedAlchemy/tracedecay/commit/b67c0bc3966bad56f00fd5fdbb890123e62a4f13))
* **mcp:** subtract redundancy path and refresh SDK ([11b49cb](https://github.com/ScriptedAlchemy/tracedecay/commit/11b49cb6032a68440e8f7d700aac7918e57dca0c))
* **mcp:** type projectless registry absence ([#1348](https://github.com/ScriptedAlchemy/tracedecay/issues/1348)) ([3a4f027](https://github.com/ScriptedAlchemy/tracedecay/commit/3a4f0275b1a47515092ada56eedaa17b7dd6f4de))
* **mcp:** unify clone lane unavailable wire protocol ([0872941](https://github.com/ScriptedAlchemy/tracedecay/commit/0872941abf21c64c6b40fc5c56fd39fdef2b2e8b))
* **mcp:** unify clone lane unavailable wire protocol ([e71732a](https://github.com/ScriptedAlchemy/tracedecay/commit/e71732aad8057a9936a22e65c04faa10fb72ca43))
* **mcp:** wait for cancel registration on the RMCP path ([53502f3](https://github.com/ScriptedAlchemy/tracedecay/commit/53502f32bf9c6b72e8274d01d0005671ffe40075))
* **mockups:** purge committed operator profile-pack snapshot ([16bf656](https://github.com/ScriptedAlchemy/tracedecay/commit/16bf656abbe1d5aecc1fd2d67049add6f17a687d))
* **mockups:** purge operator profile-pack from [#707](https://github.com/ScriptedAlchemy/tracedecay/issues/707) tip ([82cb66a](https://github.com/ScriptedAlchemy/tracedecay/commit/82cb66a2e5114ccb72f56cb42817333bfaf27b3e))
* **plugin:** align Kimi manifest check with session MCP ([5a25f49](https://github.com/ScriptedAlchemy/tracedecay/commit/5a25f491f834aa54c2bd6211e34df586ddaaf24f))
* **private-fs:** match rename contract to null-root payload ([30f07e8](https://github.com/ScriptedAlchemy/tracedecay/commit/30f07e874b0b08876c1d88cc6fe10b851f074b7c))
* **private-fs:** null RootDirectory for Windows atomic rename ([8b1e855](https://github.com/ScriptedAlchemy/tracedecay/commit/8b1e85546149af6a34830e88126c71bab397ba13))
* **private-fs:** null RootDirectory for Windows atomic rename ([9e50bc5](https://github.com/ScriptedAlchemy/tracedecay/commit/9e50bc511973d40718dc604fb1d97aca731607fd))
* **query:** align open-revision tests with lexical V16 ([#1310](https://github.com/ScriptedAlchemy/tracedecay/issues/1310)) ([c78fd23](https://github.com/ScriptedAlchemy/tracedecay/commit/c78fd23e417adca38395cee70c0d11bd34deddad))
* **query:** allow family page reader argument surface ([6c83d75](https://github.com/ScriptedAlchemy/tracedecay/commit/6c83d754defdc98af312c33d38a9f657abaff4ce))
* **query:** cover Family clone cursor in match arms ([54c0c4b](https://github.com/ScriptedAlchemy/tracedecay/commit/54c0c4b59b098681e2b7addef9d6e4488b1ef7e9))
* **query:** merge tip resolving lexical V16 conflicts ([944c218](https://github.com/ScriptedAlchemy/tracedecay/commit/944c21837e33a3db4b7f44a4596c0a20413735ea))
* **query:** skip clone fingerprint seeks on V11 fixtures ([#1309](https://github.com/ScriptedAlchemy/tracedecay/issues/1309)) ([a57c309](https://github.com/ScriptedAlchemy/tracedecay/commit/a57c30928c7debb0a926d0c738546a0bc7b76eaa))
* **query:** stamp serving gen on in-memory projection rows ([a5b06f4](https://github.com/ScriptedAlchemy/tracedecay/commit/a5b06f47540aff778d1cff844eb8f32470e24b68))
* **release:** reset unpublished 0.1.0 to beta.37 ([#1307](https://github.com/ScriptedAlchemy/tracedecay/issues/1307)) ([1706f87](https://github.com/ScriptedAlchemy/tracedecay/commit/1706f87c1d92c427cb65d5b400d196f4469cd714))
* **release:** stop beta releases bumping the SDK ([46d9e1e](https://github.com/ScriptedAlchemy/tracedecay/commit/46d9e1e80f726ed43db37c99f90949d19d09714a))
* **retrieval:** heal spool modes, remount seating, and fan-out rebase ([6bfc276](https://github.com/ScriptedAlchemy/tracedecay/commit/6bfc276cb19015ad5cdd8c5066c8461db8bd385a))
* **runtime-core:** keep CLI headroom in discovery default budget ([d01d6d8](https://github.com/ScriptedAlchemy/tracedecay/commit/d01d6d83fa5b7644bb24309feb37a08300a525db))
* **runtime:** stabilize macOS storage identities ([7251ada](https://github.com/ScriptedAlchemy/tracedecay/commit/7251ada4db7bfd49aa32353dd8060d5ee60df1e4))
* **sdk:** regenerate TS ops for similar wire aliases ([0c45808](https://github.com/ScriptedAlchemy/tracedecay/commit/0c4580867bc7b8b13e5a8f5fd61e21c228851f39))
* **sdk:** regenerate TypeScript lexical field enum ([902b5ef](https://github.com/ScriptedAlchemy/tracedecay/commit/902b5ef31455536e1708c6d7a2163ffcab46e336))
* **search-quality:** derive offline from run evidence ([cf086d0](https://github.com/ScriptedAlchemy/tracedecay/commit/cf086d0315d93dec5a084495f78096a5373e1ee3))
* **search:** version lexical artifact row codec ([3fc7b46](https://github.com/ScriptedAlchemy/tracedecay/commit/3fc7b4666c5862dd33746f315eea848f8e6cce52))
* **semantic:** include qualification evidence digests ([b1a7c3f](https://github.com/ScriptedAlchemy/tracedecay/commit/b1a7c3fd6b0235e41d30e2a846fd966ad4995118))
* **session-runtime:** pass profile refresh status into retrieval ([e26fa0c](https://github.com/ScriptedAlchemy/tracedecay/commit/e26fa0c8d8be1624264d529f8152c0466eb24dd6))
* **session-runtime:** refuse RequireFresh without a refresh worker ([630702a](https://github.com/ScriptedAlchemy/tracedecay/commit/630702adb4cfd27890f39c07f3cefdb893fa15a5))
* **session-runtime:** refuse RequireFresh without a refresh worker ([c6a217a](https://github.com/ScriptedAlchemy/tracedecay/commit/c6a217aff8b77e29a8883821ec1d6f032e3b166b))
* **session-runtime:** settle deferred refresh lifecycle ([2fe5b7a](https://github.com/ScriptedAlchemy/tracedecay/commit/2fe5b7a6060dd08064584f3edcd0bba1d32a2e7d))
* **session-temporal:** batch participant freezes ([5e629df](https://github.com/ScriptedAlchemy/tracedecay/commit/5e629df18b0616aeb145c5b3a43b31a0e0602ae9))
* **sessions:** preserve health reads during writes ([5e5453c](https://github.com/ScriptedAlchemy/tracedecay/commit/5e5453ca11ef200d5d6817092100e38269afe97c))
* **sessions:** preserve health reads during writes ([8c1553e](https://github.com/ScriptedAlchemy/tracedecay/commit/8c1553eb3e5d17dcb4423d03a6e4072601e540cb))
* **sessions:** report skipped Hermes sources as sweep failures ([257ede7](https://github.com/ScriptedAlchemy/tracedecay/commit/257ede7edb2e50746b4c0a483e8cedb1e50e0aa8))
* **sqlite:** bound busy begin below idle lease ([68dd9df](https://github.com/ScriptedAlchemy/tracedecay/commit/68dd9df6cf89d62022fbf5c056246ccc21966eb2))
* **sqlite:** wait on idle deadline for busy begin retries ([e317e78](https://github.com/ScriptedAlchemy/tracedecay/commit/e317e787de3a75e38e1d892fa6ca6d933e0b08ba))
* **sqlite:** wait on idle deadline for busy begin retries ([1fa09a7](https://github.com/ScriptedAlchemy/tracedecay/commit/1fa09a72d2b3afb4f2d7de69660445ab3bc02b91))
* **storage:** admit the live dogfood staging shape ([f6b85a8](https://github.com/ScriptedAlchemy/tracedecay/commit/f6b85a89c0e5041cf179e5e599af52fee7a18623))
* **storage:** preserve released project stores without reset ([6948293](https://github.com/ScriptedAlchemy/tracedecay/commit/69482932bade4faae8f3567069ebe0ce8ee735e8))
* **storage:** preserve released project stores without reset ([3c56c62](https://github.com/ScriptedAlchemy/tracedecay/commit/3c56c62063b3984db9d2a340c9fef433404d810d))
* **storage:** time migration chunk headroom on the statement ([d72898b](https://github.com/ScriptedAlchemy/tracedecay/commit/d72898b6ce955e70d761aca120a335b646837b97))
* **test:** fail closed when CLI binary is absent ([#1317](https://github.com/ScriptedAlchemy/tracedecay/issues/1317)) ([33fe75e](https://github.com/ScriptedAlchemy/tracedecay/commit/33fe75ec9ea7cb161e18637d4a54659c1473310f))
* **test:** restore prebuilt CLI fixture lookup ([#1319](https://github.com/ScriptedAlchemy/tracedecay/issues/1319)) ([0f1c683](https://github.com/ScriptedAlchemy/tracedecay/commit/0f1c68341de04c466e2e988ed3080fff91ef536e))
* **text-artifact:** charge successor batches from reservation ledger ([5d0874c](https://github.com/ScriptedAlchemy/tracedecay/commit/5d0874c934745b433c04f30d28118dca4b17b74c))
* **tool-sweep:** reject unavailable plain-text resources ([cd99e40](https://github.com/ScriptedAlchemy/tracedecay/commit/cd99e40fea14ab7e02e1ea8edbc8384cf063a586))
* **tool-sweep:** reject unavailable plain-text resources ([ef28e96](https://github.com/ScriptedAlchemy/tracedecay/commit/ef28e969bd63765d0d165a0051836e7da0374776))
* **ui-code:** Compare prefill, cortex wrap, freshness stall ([#1364](https://github.com/ScriptedAlchemy/tracedecay/issues/1364)) ([5f5d715](https://github.com/ScriptedAlchemy/tracedecay/commit/5f5d71587b4a99bd1b22ddceab03d4387481b755))
* **ui-code:** keep same-depth Y and 1s active poll ([70ce9fd](https://github.com/ScriptedAlchemy/tracedecay/commit/70ce9fdfa11f1087c95091791f79a9744939f29e))
* **ui-code:** poll real builds and fold crowded cortex ([4c43f3a](https://github.com/ScriptedAlchemy/tracedecay/commit/4c43f3ab2734eed89d5ab447a7479a06b10c6626))
* **ui-code:** poll real builds and fold crowded cortex ([7f7d45c](https://github.com/ScriptedAlchemy/tracedecay/commit/7f7d45cb0942dce77d0ebff686b3a0216b2ecfc2))
* **ui-code:** poll while source verification is active ([e0da20c](https://github.com/ScriptedAlchemy/tracedecay/commit/e0da20c39fba3fd91b30874fb34e3239fe53a77b))
* **ui-code:** preserve valid Code view journeys ([a740053](https://github.com/ScriptedAlchemy/tracedecay/commit/a740053a5af578b70a1b5a9cd651547921a9db53))
* **ui-code:** refresh all-scope freshness and keep stratum population ([7b50e6a](https://github.com/ScriptedAlchemy/tracedecay/commit/7b50e6a9ce34377a5761737d2bec7c4ada68e6a9))
* **ui-code:** restore bandY and 1s active poll ([81199cc](https://github.com/ScriptedAlchemy/tracedecay/commit/81199cc1554afcfded8c2e617255702776f29799))
* **ui-code:** restore space-driven cortex radius ([08d61ae](https://github.com/ScriptedAlchemy/tracedecay/commit/08d61ae6ab22aa1c0cfa60a70d372a9968cb3ce4))
* **ui-code:** state Shared Code page counts and filter semantics truthfully ([#1342](https://github.com/ScriptedAlchemy/tracedecay/issues/1342)) ([8f25809](https://github.com/ScriptedAlchemy/tracedecay/commit/8f258092f325a4ae0acba7d7799415cccff7d5aa))
* **windows:** gate watcher telemetry re-export ([2070cb3](https://github.com/ScriptedAlchemy/tracedecay/commit/2070cb3f9282431660a48f715a101408a3be8674))
* **windows:** spell fixture Git paths without verbatim prefixes ([#1329](https://github.com/ScriptedAlchemy/tracedecay/issues/1329)) ([aeb2b5c](https://github.com/ScriptedAlchemy/tracedecay/commit/aeb2b5c35f3c7385d9e5a7d62380533d8fb0bdce))
* **workflow:** keep journal reads off writer lane ([0fcf650](https://github.com/ScriptedAlchemy/tracedecay/commit/0fcf6505e97ff555bb0acf77c16f54205c7e9494))
* **workflow:** make fan-out rebound projection JSON-safe ([fb0b3db](https://github.com/ScriptedAlchemy/tracedecay/commit/fb0b3dbd04bc09dccc6187aff3bcd8d194035812))
* **workflow:** make fan-out rebound projection JSON-safe ([41063bc](https://github.com/ScriptedAlchemy/tracedecay/commit/41063bcd6893b547fc2c3ae8e526efd393ab8f16))
* **work:** replay synthesis before hydrating source context ([5fa23f7](https://github.com/ScriptedAlchemy/tracedecay/commit/5fa23f733795fef98d7a733114b9ef6a36fd3d07))
* **work:** replay synthesis before hydrating source context ([7a39c70](https://github.com/ScriptedAlchemy/tracedecay/commit/7a39c7010c7527ee4c554084aa85de02ff951efd))


### Performance Improvements

* **ci:** avoid process imports for monotonic clock probes ([2a503be](https://github.com/ScriptedAlchemy/tracedecay/commit/2a503be870e73527b533b3ec60acb58815b48e8a))
* **clones:** land parent-delta Arc-share envelope stack ([d9dfca5](https://github.com/ScriptedAlchemy/tracedecay/commit/d9dfca5e0b664bdb889b440811d63db2ae724443))
* **clones:** land parent-delta Arc-share envelope stack ([5fef3cc](https://github.com/ScriptedAlchemy/tracedecay/commit/5fef3cc809bff6a7fd86eac8ba2112056797a75c))
* **clones:** measure 100k-symbol operating envelope ([2314bd9](https://github.com/ScriptedAlchemy/tracedecay/commit/2314bd9a349479e965bc43030713ca2580b8b6d0))
* **clones:** measure 100k-symbol operating envelope ([e725037](https://github.com/ScriptedAlchemy/tracedecay/commit/e725037b10c304ffd27f94dcdf3483a70151812a))
* **clones:** re-receipt envelope after fingerprint staging ([5c4dcd6](https://github.com/ScriptedAlchemy/tracedecay/commit/5c4dcd66858470340c183b1fc67a73ba99256340))
* **clones:** seal reused complement without storing rows ([4d95906](https://github.com/ScriptedAlchemy/tracedecay/commit/4d95906c846c6c73520be24b1020f1b2895d9ae3))
* **clones:** stage fingerprint postings before the keyed tree ([e7431a2](https://github.com/ScriptedAlchemy/tracedecay/commit/e7431a295d22debcb4d8ba3d87e95bf2526edc40))
* **code-index-runtime:** batch segment dir fsync per publish ([2d5e3e8](https://github.com/ScriptedAlchemy/tracedecay/commit/2d5e3e850673812815295296b0e893b26a6cf90f))
* **code-index-runtime:** publish-driven deferred mount wake ([ae5b00b](https://github.com/ScriptedAlchemy/tracedecay/commit/ae5b00b5d7bf7327392072181bec300900ee1fb7))
* **code-index:** Arc path keys and single-pass ast-grep snippets ([4d8d8dc](https://github.com/ScriptedAlchemy/tracedecay/commit/4d8d8dc6e89330cd04517cbad1b4b8206c4e863c))
* **code-index:** Arc-share unchanged file pages on carry ([fa64253](https://github.com/ScriptedAlchemy/tracedecay/commit/fa64253948c6db107f39b083a9f6f62a4ee7a3f2))
* **code-index:** batch decode window files per worker ([6e6ad6f](https://github.com/ScriptedAlchemy/tracedecay/commit/6e6ad6f10da26c1f248ea0bd9ea6a4686fd9315a))
* **code-index:** delta-seal reuse via generation-independent identities ([#800](https://github.com/ScriptedAlchemy/tracedecay/issues/800)) ([#1336](https://github.com/ScriptedAlchemy/tracedecay/issues/1336)) ([fbb7aca](https://github.com/ScriptedAlchemy/tracedecay/commit/fbb7aca1a88308793203273815eef7c747343203))
* **code-index:** drop decoded generation before text projection ([43e5b31](https://github.com/ScriptedAlchemy/tracedecay/commit/43e5b31574dc80771c0bb0d098c20b4603121455))
* **code-index:** drop decoded generation before text projection ([8cf57ea](https://github.com/ScriptedAlchemy/tracedecay/commit/8cf57ea3c12b641cfdd5ed48b4bf38d39ec06106)), closes [#852](https://github.com/ScriptedAlchemy/tracedecay/issues/852)
* **code-index:** flat published-generation Arc-share assemble ([fbf0d98](https://github.com/ScriptedAlchemy/tracedecay/commit/fbf0d98a7e7861975d58822a70e27e1bc5859f87))
* **code-index:** omit reused rows from projection batch receipts ([85d96ab](https://github.com/ScriptedAlchemy/tracedecay/commit/85d96abc08dc3dde2f210bb3b199a2b5e81cc1bf))
* **code-index:** parent-sealed Arc-share reuse under envelope ([bcae388](https://github.com/ScriptedAlchemy/tracedecay/commit/bcae388243508d99539edb1ad355a1f3ce196509))
* **code-index:** parent-sealed Arc-share reuse under envelope ([6c7d3f3](https://github.com/ScriptedAlchemy/tracedecay/commit/6c7d3f3bd739cc2388fe1b30171915321f4c1ff0))
* **code-index:** reuse unchanged clone payloads ([f97146a](https://github.com/ScriptedAlchemy/tracedecay/commit/f97146a8d4db2d07a21c715391257f7672ec9078))
* **code-index:** reuse unchanged clone payloads ([9767f2b](https://github.com/ScriptedAlchemy/tracedecay/commit/9767f2b888e48f3b029f4babef7e0ec8b3983624))
* **code-index:** seal full_replay as parent-delta digest ([989a5d7](https://github.com/ScriptedAlchemy/tracedecay/commit/989a5d77fa9b586f82b1cf58d51999f0df7ec57b))
* **code-index:** seal reused complement without storing rows ([2415b9d](https://github.com/ScriptedAlchemy/tracedecay/commit/2415b9dd9669557068723137403ec47f6a6bbc2e))
* **code-index:** share unchanged generation payloads ([#1345](https://github.com/ScriptedAlchemy/tracedecay/issues/1345)) ([f0a7962](https://github.com/ScriptedAlchemy/tracedecay/commit/f0a79623ba0090498218b11246fd9f3d40fb64c2))
* **dogfood:** exercise measured real-project envelope ([06bc83c](https://github.com/ScriptedAlchemy/tracedecay/commit/06bc83c9f798b3ed46121a54413981c633a75d3a))
* **domain:** drop retired fastembed tool-name token ([e9ed31f](https://github.com/ScriptedAlchemy/tracedecay/commit/e9ed31fe27c759da7b13147030b7d2cb4e824f7f))
* **domain:** drop retired fastembed tool-name token ([e66535a](https://github.com/ScriptedAlchemy/tracedecay/commit/e66535a4b7244f49657cf858eb52110d49f89657))
* **query:** avoid cloning admitted lexical scores twice ([22cd13b](https://github.com/ScriptedAlchemy/tracedecay/commit/22cd13b6fcc8d0ce8d5ea4a326c7c19b4728320b))
* **query:** avoid cloning admitted lexical scores twice ([f78da6b](https://github.com/ScriptedAlchemy/tracedecay/commit/f78da6bc6bdadbd035e55d3a53d1de025ece4dd9))
* **query:** batch clone table writes, skip redundant reads ([dd4a8ec](https://github.com/ScriptedAlchemy/tracedecay/commit/dd4a8ec09fcc3b7524fc6e72992e565fe6710465))
* **query:** borrow lexical route parts and skip reject clones ([907f73f](https://github.com/ScriptedAlchemy/tracedecay/commit/907f73f29a25b0e6883d3b1daf31a08ff253e1f3))
* **query:** intern lexical terms from the insert plan's ids ([b24b703](https://github.com/ScriptedAlchemy/tracedecay/commit/b24b703c9e3834ec574c690d65aa8d0bfd60c9cb))
* **runtime-core:** shrink discovery default budget and poll slice ([ca9f136](https://github.com/ScriptedAlchemy/tracedecay/commit/ca9f1368805b209f9591e581a2289402a7cb2180))
* **text-artifact:** commit clone-successor pages in batches ([fd500ec](https://github.com/ScriptedAlchemy/tracedecay/commit/fd500ece0292e09fde486980dfe0d1c3a4380b94))


### Reverts

* **sqlite:** drop busy-begin idle-deadline change from lsp lane ([fae97ca](https://github.com/ScriptedAlchemy/tracedecay/commit/fae97ca4429eccec2aa006bbbe0d77377a55feea))

## [0.1.0-beta.37](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.36...v0.1.0-beta.37) (2026-08-22)


### Bug Fixes

* **code-index:** preserve active warmup snapshots ([6f5b1c2](https://github.com/ScriptedAlchemy/tracedecay/commit/6f5b1c29dea01daaf8a94dc0a37ded25cbf514bb))
* **code-index:** preserve active warmup snapshots ([de87992](https://github.com/ScriptedAlchemy/tracedecay/commit/de87992e34d5633537e0310404893b27432f9e56))

## [0.1.0-beta.36](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.35...v0.1.0-beta.36) (2026-08-22)


### Features

* **automation:** add crate-owned run label vocabulary ([70ba894](https://github.com/ScriptedAlchemy/tracedecay/commit/70ba8946b1ab3599f215a421fc636d7a49ed9c22))
* **automation:** emit typed tombstone label on skill consolidations ([8cb732e](https://github.com/ScriptedAlchemy/tracedecay/commit/8cb732e84ae26fe6af6792d6f581149eb0d7f516))
* **automation:** wire typed skill-overlap tombstone label into production consolidation records ([4eb0f20](https://github.com/ScriptedAlchemy/tracedecay/commit/4eb0f20465ac4cb8878691a6a8758982eb8f3868))
* **code-index:** resume sealed lexical sources ([da9ead0](https://github.com/ScriptedAlchemy/tracedecay/commit/da9ead09902b73c05e5abffb6cbe262f24cc792d))
* **daemon:** mount durable lexical artifacts ([bc991d1](https://github.com/ScriptedAlchemy/tracedecay/commit/bc991d1473036758d98b8f173f8f92739d20fe89))
* **query:** complete durable lexical artifact cutover ([aa2cc26](https://github.com/ScriptedAlchemy/tracedecay/commit/aa2cc26d20e5edba48a23445e536aa5c4cfcfe42))
* **query:** resume bounded artifact finalization ([f666b6a](https://github.com/ScriptedAlchemy/tracedecay/commit/f666b6a7716e98db4ae8052463ed6a59bd7998cd))
* **retention:** withdraw failed text artifacts ([c87ed0d](https://github.com/ScriptedAlchemy/tracedecay/commit/c87ed0d0e760da363b992d7f4d1aeb08b39d54a3))
* **retention:** zero-copy replay retirement (stage 0b of plan 40) ([0bd09ce](https://github.com/ScriptedAlchemy/tracedecay/commit/0bd09cec5e0bb18455979df37dc3c61df5ab9462))


### Bug Fixes

* **agent-hosts:** admit authored overlap partners ([22dbc1d](https://github.com/ScriptedAlchemy/tracedecay/commit/22dbc1dc9b55f56bb5f9415f752a7890d8de7f93))
* **agent-hosts:** bind overlap tombstones to exact pairs ([ef34f73](https://github.com/ScriptedAlchemy/tracedecay/commit/ef34f73e5826109f19cb3fb0cf733bca17253113))
* **agent-hosts:** bind overlap tombstones to exact pairs ([4abbf4c](https://github.com/ScriptedAlchemy/tracedecay/commit/4abbf4c240bf39fcb63efad3846087dfe967b656))
* **automation:** persist consolidation tombstones atomically ([efa8ea4](https://github.com/ScriptedAlchemy/tracedecay/commit/efa8ea47989d75793e2737e88169840e3c0a01b8))
* **automation:** persist consolidation tombstones atomically ([aae11dd](https://github.com/ScriptedAlchemy/tracedecay/commit/aae11dd51ef6ae6a1f66f74194fcb19c04fb0fcf))
* **automation:** preserve field-specific duration errors ([cd5f9c1](https://github.com/ScriptedAlchemy/tracedecay/commit/cd5f9c1e7e8c58c3c3ca6895da29f30f4aa9fe9b))
* **automation:** return consolidation receipts before sync ([d80cbd3](https://github.com/ScriptedAlchemy/tracedecay/commit/d80cbd34515dccebeaa31f96df4d176005faa836))
* **automation:** validate skill overlap tombstones ([6973717](https://github.com/ScriptedAlchemy/tracedecay/commit/6973717199dde18956e08b11e97a5e466876b918))
* **catalog:** unpin eight existing application-surface operations ([40d72f0](https://github.com/ScriptedAlchemy/tracedecay/commit/40d72f0cc2132350924b4a71f38457d4e645fea5))
* **catalog:** unpin eight existing application-surface operations ([d0697b4](https://github.com/ScriptedAlchemy/tracedecay/commit/d0697b431a87ec89f5891aa4b1d8ca86a748b894))
* **code-index:** charge the sealed decode window ([2c9fe58](https://github.com/ScriptedAlchemy/tracedecay/commit/2c9fe5809289faf3f5483b32b0fd9810ca11ae9e))
* **code-index:** keep cursor offsets internal ([95c7a78](https://github.com/ScriptedAlchemy/tracedecay/commit/95c7a78262a8cb495c0ac59fb70b63021baeea39))
* **code-index:** page large sealed files ([eb0763a](https://github.com/ScriptedAlchemy/tracedecay/commit/eb0763ac4658eda9f02d0ecf70eab9f339335744))
* **code-index:** serialize text artifact publication ([15de2a7](https://github.com/ScriptedAlchemy/tracedecay/commit/15de2a71bda55800e184fff66650813735aba4e8))
* **daemon:** alias observability producers per exact store authority ([8b11a11](https://github.com/ScriptedAlchemy/tracedecay/commit/8b11a11be2ca51a00dba846589f9dbadf4055f71))
* **daemon:** alias observability producers per exact store authority ([4418102](https://github.com/ScriptedAlchemy/tracedecay/commit/44181022b0b4d946963fdaaa837219beb43f9cb8))
* **daemon:** bound lexical artifact activation ([48a4977](https://github.com/ScriptedAlchemy/tracedecay/commit/48a49771196bab648991de10027325ed0c02a5b8))
* **daemon:** keep runtimeless drops retiring until the drain confirms ([4757f6a](https://github.com/ScriptedAlchemy/tracedecay/commit/4757f6a129645deffd7645e42f126ca47a5e902e))
* **daemon:** keep runtimeless drops retiring until the drain confirms ([f61afbd](https://github.com/ScriptedAlchemy/tracedecay/commit/f61afbd024523ad5b6a596d6f15455c267628474))
* **daemon:** key observability aliases by store authority ([5a44002](https://github.com/ScriptedAlchemy/tracedecay/commit/5a44002287078ef75f87d6700d6650d65c29127c))
* **daemon:** preserve linked-root observability policy ([e62a29f](https://github.com/ScriptedAlchemy/tracedecay/commit/e62a29fc6598a77d073ec8411df44b8d8ef84a96))
* **daemon:** preserve linked-root observability policy ([eda2929](https://github.com/ScriptedAlchemy/tracedecay/commit/eda292906bb09a66e32bd4c09ede241fa0c8277a))
* **daemon:** preserve text build interruptions ([084d5f3](https://github.com/ScriptedAlchemy/tracedecay/commit/084d5f309f9cc5314ae94bbd0aef29126d4b8101))
* **daemon:** rebuild incompatible lexical artifacts ([f05a7c7](https://github.com/ScriptedAlchemy/tracedecay/commit/f05a7c767dc28391f5261cd620c87f9d65126329))
* **daemon:** rebuild unavailable text artifacts ([1aeff5f](https://github.com/ScriptedAlchemy/tracedecay/commit/1aeff5f13fd6c5c85303bd37a4d8e63b6708342f))
* **daemon:** retain alias observability identity ([381a4d8](https://github.com/ScriptedAlchemy/tracedecay/commit/381a4d817f32e5d56ee949c9d8549d7da0b36cb4))
* **daemon:** retain observability owners through shutdown ([496bd52](https://github.com/ScriptedAlchemy/tracedecay/commit/496bd52efcef8018930d3f48e7a839e9705300e8))
* **global-db:** align refusal coverage with cursor authority ([aa11fd2](https://github.com/ScriptedAlchemy/tracedecay/commit/aa11fd20a31b30b0eea094cb1bf15a40f25b4ef2))
* **global-db:** clear admission refusals in the scoped authority reset ([8a2849d](https://github.com/ScriptedAlchemy/tracedecay/commit/8a2849db732eb681c8d1d652b71b2afc4ed9de7c))
* **global-db:** converge only different-output provenance collisions ([5e32f13](https://github.com/ScriptedAlchemy/tracedecay/commit/5e32f131d20e4c9b4f32fab3200cfed70c342587))
* **global-db:** converge refusal coverage on fast-path re-admits ([211b968](https://github.com/ScriptedAlchemy/tracedecay/commit/211b968b911a85d94d2e7f91683a53340aa9a406))
* **global-db:** durable terminal coverage for observation collisions ([4868b1b](https://github.com/ScriptedAlchemy/tracedecay/commit/4868b1b997b01309ba0b4d033854c272bfbf4f84))
* **global-db:** enforce retention scope authority ([fddb6d5](https://github.com/ScriptedAlchemy/tracedecay/commit/fddb6d5c41746c4da470f5389211d4e712c21c3f))
* **global-db:** enforce retention scope authority ([21ba4b7](https://github.com/ScriptedAlchemy/tracedecay/commit/21ba4b712776b978b62f21bfa0142cb37f1eaf7e))
* **global-db:** make collision refusal progress durable ([9adad7a](https://github.com/ScriptedAlchemy/tracedecay/commit/9adad7af0377221d4cbb7056e1b9696deff79b39))
* **global-db:** make observation collisions terminal ([236df00](https://github.com/ScriptedAlchemy/tracedecay/commit/236df00cca6c31bfe2c4942b8d962349c8362c9c))
* **global-db:** prove collision fast-path work ([8e91fef](https://github.com/ScriptedAlchemy/tracedecay/commit/8e91fefc0d38d06d1b6962d02516b733d5f4707d))
* **global-db:** record refusal marker and coverage atomically ([e198d80](https://github.com/ScriptedAlchemy/tracedecay/commit/e198d80781c2b5046199e01341fd8300a3bbdbbb))
* **global-db:** scope admission work traces ([5803ed0](https://github.com/ScriptedAlchemy/tracedecay/commit/5803ed0943a1007dddc4cee4a08645ab8efd10f6))
* **global-db:** surface refusal frontier advance construction errors ([cef7761](https://github.com/ScriptedAlchemy/tracedecay/commit/cef77619f7d107175c46077fc7d8a36f2775104a))
* **global-db:** treat source generations as opaque identities ([bd92565](https://github.com/ScriptedAlchemy/tracedecay/commit/bd92565c3f1930cb7467546bd292d06c9165125b))
* **graph:** enforce private replay root ([3bc6e1a](https://github.com/ScriptedAlchemy/tracedecay/commit/3bc6e1a5279d7efeb8ddc15a594024e3ff98210e))
* **graph:** preserve replay collision error contract ([3ea49da](https://github.com/ScriptedAlchemy/tracedecay/commit/3ea49da7dba79abcba4c0225f629d840f655858a))
* **graph:** preserve staged replay unlink identity ([dccb483](https://github.com/ScriptedAlchemy/tracedecay/commit/dccb48329cd346198e2a6803113655c8a1fded34))
* **graph:** verify lazy replay sources ([d46b55d](https://github.com/ScriptedAlchemy/tracedecay/commit/d46b55dc5eabc76a59fa42945677e87fdb04edfe))
* **observability:** replay durable policy across restarts ([bf46b23](https://github.com/ScriptedAlchemy/tracedecay/commit/bf46b23eab417e35dbdf96b96d608d3707040530))
* **query:** bind artifact reader to verified file ([56ed654](https://github.com/ScriptedAlchemy/tracedecay/commit/56ed654f7f8a3ec67b7f4f93b1a634ddd4e04cb6))
* **query:** bound document integrity verification ([5904329](https://github.com/ScriptedAlchemy/tracedecay/commit/59043290f0797e57bbba185a30af8e50fc3a4a01))
* **query:** bound document integrity verification ([5a8bf7c](https://github.com/ScriptedAlchemy/tracedecay/commit/5a8bf7c295eec094307ea2202ca3d29550b2222b))
* **query:** bound finalization result size ([a31c5ba](https://github.com/ScriptedAlchemy/tracedecay/commit/a31c5ba258037cae6d4ab575227ccea5d4422f3f))
* **query:** conservatively charge n-gram scratch ([6acd07d](https://github.com/ScriptedAlchemy/tracedecay/commit/6acd07d595e17412da259941c8f7c6d33d8bbf0b))
* **query:** deduplicate streamed lexical documents ([b2af77d](https://github.com/ScriptedAlchemy/tracedecay/commit/b2af77db8acc3ce886973fec1fae2857d07799d3))
* **query:** flatten lexical ngram intersections ([eb4df8d](https://github.com/ScriptedAlchemy/tracedecay/commit/eb4df8dc1522e7e2d6604cafe8a467ecf45f0788))
* **query:** harden lexical artifact opens ([e2cdbe1](https://github.com/ScriptedAlchemy/tracedecay/commit/e2cdbe18802dd8a3f2450157d24c0adee0d1d2c3))
* **query:** honest artifact memory ledger and bounded top-K reads (B2) ([bb372f6](https://github.com/ScriptedAlchemy/tracedecay/commit/bb372f6bdce413201ae87104225d1f4020b6c758))
* **query:** make artifact sealing fail closed ([9a5b83e](https://github.com/ScriptedAlchemy/tracedecay/commit/9a5b83ea9e0d814f8f33d3aeb29ee42f146f1a3c))
* **query:** retain bounded artifact cache accounting ([1f3205d](https://github.com/ScriptedAlchemy/tracedecay/commit/1f3205d5015975262ab3a187e1ece95ec7954e62))
* **query:** seek native keys during artifact finalization ([57e2141](https://github.com/ScriptedAlchemy/tracedecay/commit/57e21415e1e16a485430e6885a25fdaa9663591e))
* **query:** stream lexical artifact candidates ([7799c9e](https://github.com/ScriptedAlchemy/tracedecay/commit/7799c9ea3b01ae1374caffb29872a578c68dace7))
* **query:** type finalization accumulator ([f012622](https://github.com/ScriptedAlchemy/tracedecay/commit/f012622a7c9c85a853e7b01cd1ab084fe991644b))
* **query:** use stable Windows file identity ([26087ea](https://github.com/ScriptedAlchemy/tracedecay/commit/26087ea7ae69baa2c52d5ae694394e82024c0e09))
* **query:** use stable Windows file identity ([1da54aa](https://github.com/ScriptedAlchemy/tracedecay/commit/1da54aad79518c00d15a795b8e2ed4e36b5e9cc9))
* **query:** verify artifact identity across platforms ([34cd15a](https://github.com/ScriptedAlchemy/tracedecay/commit/34cd15a9615286956a31815574f1249924bcb943))
* **query:** verify durable lexical artifact handle ([29641b8](https://github.com/ScriptedAlchemy/tracedecay/commit/29641b8ef07691faebbb6c466821772191c2d249))
* **query:** verify staged artifacts before sealing ([4de90e8](https://github.com/ScriptedAlchemy/tracedecay/commit/4de90e8a0afafb67d766404ccf6f5c983b93181c))
* **retention:** cancel artifact apply verification ([231ce35](https://github.com/ScriptedAlchemy/tracedecay/commit/231ce355a6c68784222746d178f5205202652ddc))
* **retention:** expose artifact inventory diagnostics ([dbd5163](https://github.com/ScriptedAlchemy/tracedecay/commit/dbd516301528bb2f9b7c596149150445580e43ea))
* **retention:** harden graph replay retirement ([63f0426](https://github.com/ScriptedAlchemy/tracedecay/commit/63f0426999b964af77e6317b1e10830c3a82a044))
* **retention:** mount cancellation through apply ([5aadb57](https://github.com/ScriptedAlchemy/tracedecay/commit/5aadb57f68cda71728c0c928606e13f1b42371b5))
* **retention:** reclaim orphan text artifacts safely ([418504b](https://github.com/ScriptedAlchemy/tracedecay/commit/418504b2835329af0f0354b3cd0ea99fcb0addc7))
* **retention:** run artifact-only maintenance ([9725875](https://github.com/ScriptedAlchemy/tracedecay/commit/9725875a198d47be2eb953220e2041f18bbeb6c2))
* **runtime-core:** bind test runtimes to profile identity ([39137d1](https://github.com/ScriptedAlchemy/tracedecay/commit/39137d18044805c412a2d3b1273da134c3c3012a))
* **runtime-core:** bind test runtimes to profile identity ([626369a](https://github.com/ScriptedAlchemy/tracedecay/commit/626369a95aa87264682e115878f777d98fbaa46c))
* **runtime-core:** derive test runtime identity per fixture root ([5d1d70e](https://github.com/ScriptedAlchemy/tracedecay/commit/5d1d70e3ae8fb663c8a4d5e8567f373fb519871e))
* **storage:** keep schema installation authority-bound ([3c26c02](https://github.com/ScriptedAlchemy/tracedecay/commit/3c26c029e808c87759ef29bc8791f1dbddd17b7d))
* **storage:** keep schema installation authority-bound ([bcdbf82](https://github.com/ScriptedAlchemy/tracedecay/commit/bcdbf824e6af211b66369c6299568543f3c475cf))


### Performance Improvements

* **code-index:** bound sealed source layout memory ([b07a63c](https://github.com/ScriptedAlchemy/tracedecay/commit/b07a63c5d36e7bf363d93ff2c0a686933377a0d7))
* **daemon:** batch artifact finalization rows ([ffd0c5f](https://github.com/ScriptedAlchemy/tracedecay/commit/ffd0c5fc3c8c7fbcee75d1238e8de27be91e4c9b))
* **graph:** stop eager replay seal copies ([d13a013](https://github.com/ScriptedAlchemy/tracedecay/commit/d13a0135320919295910572fac86457c26dbbe26))
* **graph:** stop eager replay seal copies ([b2a0577](https://github.com/ScriptedAlchemy/tracedecay/commit/b2a05773313d1621f132a05d9e19bd63d4535078))
* **retention:** keep artifact census metadata-only ([90074fe](https://github.com/ScriptedAlchemy/tracedecay/commit/90074feabe4abc6f87a4ab5fb81261c536e25cee))

## [0.1.0-beta.35](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.34...v0.1.0-beta.35) (2026-08-22)


### Bug Fixes

* **benches:** wrap manifests for verified graph publish ([a519d85](https://github.com/ScriptedAlchemy/tracedecay/commit/a519d850606e40c80a513f41292617d86f692e2e))
* **code-index:** wrap bench manifest for verified publish ([9c16732](https://github.com/ScriptedAlchemy/tracedecay/commit/9c16732d6dce7c5c1f4ff3f1727ad925f0613f19))
* **context:** preserve git evidence during graph warmup ([a1ae71b](https://github.com/ScriptedAlchemy/tracedecay/commit/a1ae71b9dc49c2d873b166d4e417fa5205488ddb))
* **context:** propagate terminal graph failures ([db76b58](https://github.com/ScriptedAlchemy/tracedecay/commit/db76b5858ae94295a421070812d134b1510455e8))
* **graph-db:** wrap bench manifest for verified publish ([f191c77](https://github.com/ScriptedAlchemy/tracedecay/commit/f191c77d5337164c8f56ece7962fd1aeacf5d580))
* **graph-db:** wrap mismatch bench manifests for verified publish ([4c9c06a](https://github.com/ScriptedAlchemy/tracedecay/commit/4c9c06a6ae1192259722e60e2bc21004c8def950))
* **release:** detect aliased feature owners ([2b88657](https://github.com/ScriptedAlchemy/tracedecay/commit/2b886570804550e041ca47b27c18f796613e5e7d))
* **release:** reject shadow feature ownership ([d657644](https://github.com/ScriptedAlchemy/tracedecay/commit/d6576445e3151f4ec832e026898b4856502f4957))
* **release:** stream release metadata validation ([a362e21](https://github.com/ScriptedAlchemy/tracedecay/commit/a362e21f0391d19696d4148818fd14b7bcf38bcc))
* **release:** validate exact published prerelease ([583f8a9](https://github.com/ScriptedAlchemy/tracedecay/commit/583f8a95724f8e9f39181bf7b0eaa7b93406dd61))
* **release:** validate exact published prerelease ([ed1eadc](https://github.com/ScriptedAlchemy/tracedecay/commit/ed1eadc4aca33eea2ca89ae2eb784e915c5e8d31))
* **release:** validate semantic feature owner ([1e62bb2](https://github.com/ScriptedAlchemy/tracedecay/commit/1e62bb2f65c3f8e7a4f13c7ce92cdaeeda72e098))
* **release:** validate semantic feature owner ([0eaeed3](https://github.com/ScriptedAlchemy/tracedecay/commit/0eaeed38b508fa1cf7fd30525694709fefd8f0c3))
* **rusqlite-runtime:** move lease_clock module below production items ([b216304](https://github.com/ScriptedAlchemy/tracedecay/commit/b2163041ace6fdbedd0f8dce0dc7eff10a7061da))
* **rusqlite-runtime:** move lease_clock test module below production items ([4adb71f](https://github.com/ScriptedAlchemy/tracedecay/commit/4adb71fe20d01e74855771dc726e8631459ae140))
* **tests:** satisfy workspace clippy gates ([5c34626](https://github.com/ScriptedAlchemy/tracedecay/commit/5c34626e932f08d47823fc5b88c38502f2d1e66a))
* **tests:** satisfy workspace Clippy gates ([59f7875](https://github.com/ScriptedAlchemy/tracedecay/commit/59f7875414c5a29ed1029b823627af5fe7d20a47))

## [0.1.0-beta.34](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.33...v0.1.0-beta.34) (2026-08-22)


### Bug Fixes

* **graph:** resolve sealed replays from the canonical generation root ([5ddd162](https://github.com/ScriptedAlchemy/tracedecay/commit/5ddd16271e8ee288e3973ecd914e84d5d762a93f))

## [0.1.0-beta.33](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.32...v0.1.0-beta.33) (2026-08-21)


### Bug Fixes

* **build:** restore root lint gate ([c25e8a1](https://github.com/ScriptedAlchemy/tracedecay/commit/c25e8a1d99b11a2051c7fcbe5eb48da2866a6c93))
* **code-index:** restore lexical source lint gates ([484510c](https://github.com/ScriptedAlchemy/tracedecay/commit/484510c7449894bb49884a4b6b7cadaa68b033df))
* **context:** preserve fallback results during warmup ([89cbecc](https://github.com/ScriptedAlchemy/tracedecay/commit/89cbecc232cbcfa007709afa81433ee0b3a3d821))
* **query:** right-size lexical ngram pages ([cdfe2ea](https://github.com/ScriptedAlchemy/tracedecay/commit/cdfe2ea97bcef3780085d6c0059be4d11025e70c))
* **runtime:** preserve context during index warmup ([da6eb98](https://github.com/ScriptedAlchemy/tracedecay/commit/da6eb987f0b71651745fe9e9481f2d0226001514))

## [0.1.0-beta.32](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.31...v0.1.0-beta.32) (2026-08-21)


### Features

* **query:** add bounded lexical artifacts ([781657e](https://github.com/ScriptedAlchemy/tracedecay/commit/781657e2a5d3d994a0b53e6e200f354509225d02))

## [0.1.0-beta.31](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.30...v0.1.0-beta.31) (2026-08-21)


### Features

* **code-index:** stream verified import evidence ([c11cb0d](https://github.com/ScriptedAlchemy/tracedecay/commit/c11cb0da20f0e5405dbe0d9782e353488430f09f))

## [0.1.0-beta.30](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.29...v0.1.0-beta.30) (2026-08-21)


### Features

* **code-index:** stream verified lexical pages ([975caf8](https://github.com/ScriptedAlchemy/tracedecay/commit/975caf8c7533deb16d6a2540f392882989c1865b))


### Bug Fixes

* **projection:** converge predecessor before host drains ([beb69da](https://github.com/ScriptedAlchemy/tracedecay/commit/beb69dabb6ab743af4476fef65e7f339ee399f6e))


### Performance Improvements

* **query:** bound ngram posting storage ([fe23b94](https://github.com/ScriptedAlchemy/tracedecay/commit/fe23b943a05054faba9becad8236d0f97496e754))

## [0.1.0-beta.29](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.28...v0.1.0-beta.29) (2026-08-21)


### Features

* **agent-hosts:** auto-trust Codex managed hooks on install and update ([dbed6d3](https://github.com/ScriptedAlchemy/tracedecay/commit/dbed6d3f18d7a9651d6f790db000088de79d3680))
* **agent-hosts:** auto-trust Codex managed hooks on install and update ([83be52d](https://github.com/ScriptedAlchemy/tracedecay/commit/83be52d382d6f14219063b6a681460de964a8926))
* **automation:** make session-evidence budget backoff window configurable ([1524f03](https://github.com/ScriptedAlchemy/tracedecay/commit/1524f032cca7ac9661a25f721f39acd166563e4d))
* **automation:** typed session-evidence budget backoff for scheduler skips ([dd5b677](https://github.com/ScriptedAlchemy/tracedecay/commit/dd5b6779c770cdd6e25240e35fd3d5c9a1bd8552))
* **code-index:** configure native graph activation ([4be1897](https://github.com/ScriptedAlchemy/tracedecay/commit/4be1897dd9809bf60e7e950f989b410c2c478b0c))
* mount privacy remediation, multi-root dashboard scope, native-integration notifications ([70182de](https://github.com/ScriptedAlchemy/tracedecay/commit/70182de3eae04a3cf81b03d6b2274de8fc0536cb))
* **privacy:** rescan at-rest LCM store bytes under current detector ([1c58d39](https://github.com/ScriptedAlchemy/tracedecay/commit/1c58d39caf5311ff30bb121cdc1e71ec68764632))
* **privacy:** rescan at-rest LCM store bytes under the current detector ([327011a](https://github.com/ScriptedAlchemy/tracedecay/commit/327011a7460f2ec220b50b96ead256e85f87c097))
* **private-fs:** mount quota-aware available_space ([747999e](https://github.com/ScriptedAlchemy/tracedecay/commit/747999e9164de414916e0652af4ea1bc874b8f2a))
* **private-fs:** mount quota-aware available_space ([1edb427](https://github.com/ScriptedAlchemy/tracedecay/commit/1edb42763004990b019cd7f57fcccebd517864a4))
* **rusqlite-runtime:** expose exclusive maintenance checkpoint port ([f8de48d](https://github.com/ScriptedAlchemy/tracedecay/commit/f8de48d0c9ef50f2f680c6b3eaf2a1f7b2504152))
* **rusqlite-runtime:** expose exclusive maintenance checkpoint port ([6eb16dd](https://github.com/ScriptedAlchemy/tracedecay/commit/6eb16dd6dd3c3c5808218f34d364dc2f84ba9ae1))
* **rusqlite-runtime:** expose exclusive maintenance checkpoint port ([a13a7f4](https://github.com/ScriptedAlchemy/tracedecay/commit/a13a7f463f47b35eb79e7d08d85b29889aec766b))
* **scout:** remount the Context Scout producer path and Plan 20 flag ([ab6099e](https://github.com/ScriptedAlchemy/tracedecay/commit/ab6099e45651a249d7699cb2300cd8764a0cea66))


### Bug Fixes

* **agent-hosts:** adopt receiptless cataloged deploys on install/update ([8c82f0d](https://github.com/ScriptedAlchemy/tracedecay/commit/8c82f0dd641448f64ac65a566ac72d79cb767316))
* **agent-hosts:** adopt receiptless cataloged deploys on install/update ([3ecb5a0](https://github.com/ScriptedAlchemy/tracedecay/commit/3ecb5a0bd4047a6812043e4acf7b6fa1ccef7aef))
* **agent-hosts:** gate receiptless adoption on explicit authority ([1044ce5](https://github.com/ScriptedAlchemy/tracedecay/commit/1044ce5a7602027157488d50f5d43ec5eac90b75))
* **agent-hosts:** gate receiptless adoption on explicit authority ([6b07061](https://github.com/ScriptedAlchemy/tracedecay/commit/6b07061ad26376437f058a95a8c399b3ab71ec36))
* **agent-hosts:** grant Claude plugin wildcard ([fbf65bf](https://github.com/ScriptedAlchemy/tracedecay/commit/fbf65bf6f2eceb577606979d8dea53f4e21914a7))
* **agent-hosts:** preserve multicall interpreter name ([1f50ffd](https://github.com/ScriptedAlchemy/tracedecay/commit/1f50ffdbaf9808d1f951a51f0c18eff1eea9e383))
* **agent-hosts:** preserve original mode on host config backups ([f4fbdcb](https://github.com/ScriptedAlchemy/tracedecay/commit/f4fbdcb078b7aea7126490ca813a1da31c14f6dd))
* **agent-hosts:** recover versioned registration paths ([bda88ee](https://github.com/ScriptedAlchemy/tracedecay/commit/bda88ee2825694a1eedc256e51e8dfd6c043630f))
* **agent-hosts:** report usable ownership recovery ([9c7ae7d](https://github.com/ScriptedAlchemy/tracedecay/commit/9c7ae7d27823031f41763301fe4faa28c0794dd0))
* **agent-hosts:** require explicit receiptless adoption ([8ec75e8](https://github.com/ScriptedAlchemy/tracedecay/commit/8ec75e8c9328cfda3b5fb1360b4f3431c17e3b78))
* **agent-hosts:** retain profile memory graph port in user harness ([ef23c7c](https://github.com/ScriptedAlchemy/tracedecay/commit/ef23c7c153e0a470e6bee3c1f5f8aa09a68f9ded))
* **agent-hosts:** sync Codex hook trust in activation, prune on removal ([21fdaa0](https://github.com/ScriptedAlchemy/tracedecay/commit/21fdaa073d8a32067a33ad976f9576eacd38c06c))
* **application:** bind session evidence budget suppressed label ([320464f](https://github.com/ScriptedAlchemy/tracedecay/commit/320464f2bc5101f2582d37f4c70eb9fdfc1d2697))
* **application:** return typed work-catalog identity failures ([0398bb4](https://github.com/ScriptedAlchemy/tracedecay/commit/0398bb4081db1eb32c90d9587590a31152978179))
* **automation:** dedicate suppressed-tick skip reason and reject zero window ([fbf12e2](https://github.com/ScriptedAlchemy/tracedecay/commit/fbf12e2076739cd62f2d4f198ffc0279279352d4))
* **automation:** distinguish budget backoff skips ([d775002](https://github.com/ScriptedAlchemy/tracedecay/commit/d775002d9f5b935f5a732d7d234b10bfe0a5f15f))
* **automation:** preserve budget backoff ordering ([18f1237](https://github.com/ScriptedAlchemy/tracedecay/commit/18f1237cd6572838f13ebb010743692492c98b14))
* **automation:** share evidence budget labels ([7002612](https://github.com/ScriptedAlchemy/tracedecay/commit/70026120a4967e1db541a486829066cf32e8c2e5))
* **build:** preserve lean feature compilation ([060046f](https://github.com/ScriptedAlchemy/tracedecay/commit/060046fc1bd2e9f554d17d49114cdd239b6300de))
* **build:** satisfy Rust 1.97 Clippy policy ([4926a59](https://github.com/ScriptedAlchemy/tracedecay/commit/4926a5939390bb721fe1e6ed5a5318be654d88da))
* **claude:** separate row and message identities ([b785e63](https://github.com/ScriptedAlchemy/tracedecay/commit/b785e6327acefbfa8ccda55fbb994b699a0067ec))
* **cli:** carry the status deadline into daemon tool calls ([dfa752a](https://github.com/ScriptedAlchemy/tracedecay/commit/dfa752a31f79b8edfbf7d975cbacc5797efac401))
* **cli:** classify read-only startup policy ([bcd937a](https://github.com/ScriptedAlchemy/tracedecay/commit/bcd937a5943cfd72f0b4d0c55127a97eff4c727f))
* **cli:** forward receiptless adoption authority ([e2b173e](https://github.com/ScriptedAlchemy/tracedecay/commit/e2b173e8487721178c94848a9cbbef37e9182a5e))
* **cli:** prevent implicit host repairs ([a762092](https://github.com/ScriptedAlchemy/tracedecay/commit/a76209206e586391998e158ee6f227a0625db451))
* **cli:** request the code-index reconcile init reports ([2e066ad](https://github.com/ScriptedAlchemy/tracedecay/commit/2e066ad0f92f934cf14e5ce294158c1a453ad2fe))
* **cli:** require confirmed host adoption ([a275cc5](https://github.com/ScriptedAlchemy/tracedecay/commit/a275cc5b0c63ca2b8df5cde4209d6bb4dd1d2481))
* **cli:** skip install checks for nested inspections ([89c1951](https://github.com/ScriptedAlchemy/tracedecay/commit/89c195195146808ff75a33ea7e330c7a2e21be49))
* **cli:** update explicit reinstall test imports ([6424fd0](https://github.com/ScriptedAlchemy/tracedecay/commit/6424fd02f36dfd1570f69e5173516bdce78c58b5))
* **code-index:** code-index leftover slice for [#421](https://github.com/ScriptedAlchemy/tracedecay/issues/421), full-scope dispatch, sealed-branch shard key ([fa37dd9](https://github.com/ScriptedAlchemy/tracedecay/commit/fa37dd9779bb31a3d87d8692ba4885436f7f10aa))
* **code-index:** compile graph policy without test authority ([2dbc2ea](https://github.com/ScriptedAlchemy/tracedecay/commit/2dbc2ead8815fe55d29440e50c4c73e06ca886e0))
* **code-index:** dispatch active generations by exact full scope ([49f8acc](https://github.com/ScriptedAlchemy/tracedecay/commit/49f8acc7c097bb2a68b03ce745c9d58d78112bfe))
* **code-index:** fail closed on late ceiling install ([63b012c](https://github.com/ScriptedAlchemy/tracedecay/commit/63b012ccaf3496532927edade960f364f57e02de))
* **code-index:** honor daemon worker ceiling ([95819cb](https://github.com/ScriptedAlchemy/tracedecay/commit/95819cbc70d99cb4cdc49bd3df258a08e41ce34e))
* **code-index:** honor daemon worker ceiling ([bf8f4fd](https://github.com/ScriptedAlchemy/tracedecay/commit/bf8f4fd15e9196364a8352a97bf1324761a10e3e))
* **code-index:** reclaim graph manifest memo ([0dcdd8f](https://github.com/ScriptedAlchemy/tracedecay/commit/0dcdd8f09df6e6bc550594fe9c4e771950473d65))
* **code-index:** refuse graph before retained hydration ([70d091e](https://github.com/ScriptedAlchemy/tracedecay/commit/70d091e7995b92cd79a2b08375099321f1854219))
* **code-index:** serialize worker ceiling setup ([3b371c6](https://github.com/ScriptedAlchemy/tracedecay/commit/3b371c6490dca83728a0d46a8daf9378f1b8a3fc))
* **code-index:** serve text when graph budget is refused ([10745a1](https://github.com/ScriptedAlchemy/tracedecay/commit/10745a1e2e109f30b2226c9d24cb1e159ead0cd7))
* **code-index:** update graph policy on remount ([99c50aa](https://github.com/ScriptedAlchemy/tracedecay/commit/99c50aa3c6e9a9d79630fb531eb56f1c6c6a050d))
* **codex:** bind stable observation source context ([88ad214](https://github.com/ScriptedAlchemy/tracedecay/commit/88ad214316344be19018ed5f3ec78fdd97484851))
* **config:** converge native graph setting on existing stores ([8c74c58](https://github.com/ScriptedAlchemy/tracedecay/commit/8c74c58dac875f8a03e34be4f69652e676307785))
* **cursor:** stabilize canonical observation context ([cf4868a](https://github.com/ScriptedAlchemy/tracedecay/commit/cf4868acf9cb0f0df38c9702abdd359ec9755195))
* **daemon:** bound shutdown coordinator receipts ([7c11144](https://github.com/ScriptedAlchemy/tracedecay/commit/7c11144364f8a248fad4f55d2a9598cddff7be8f))
* **daemon:** defer slow repository discovery instead of failing open ([39bbac1](https://github.com/ScriptedAlchemy/tracedecay/commit/39bbac1180d5152f30f48f0e9d67ec08117724e3))
* **daemon:** drain terminal graph owner states ([2f7239e](https://github.com/ScriptedAlchemy/tracedecay/commit/2f7239e5b7e4ed38ac49ab7d3aea93c641781bee))
* **daemon:** drain terminal graph owner states ([a0310e6](https://github.com/ScriptedAlchemy/tracedecay/commit/a0310e6a8b3a8eadd99a51be812d0ff51c6f748f))
* **daemon:** harden first-index recovery ([a4e47ba](https://github.com/ScriptedAlchemy/tracedecay/commit/a4e47ba0964ed4326d17f3a08a7b8dfc6ad85cd3))
* **daemon:** harden project privacy and status routing ([f1655c8](https://github.com/ScriptedAlchemy/tracedecay/commit/f1655c8ae3efc44c229f7ee7eab760a1aec57558))
* **daemon:** honor graph policy for linked worktrees ([788d824](https://github.com/ScriptedAlchemy/tracedecay/commit/788d824d0ed8d9bf1455d4f8c89a663a57166f58))
* **daemon:** join active work attempt processes ([9f18046](https://github.com/ScriptedAlchemy/tracedecay/commit/9f1804681716825a0bc0dd4ebf58b89a7d2b62a4))
* **daemon:** join active work attempt processes ([f221dc7](https://github.com/ScriptedAlchemy/tracedecay/commit/f221dc776d04053324e1e25671baa83f0fefb327))
* **daemon:** join bounded hook cycle workers ([fcb5443](https://github.com/ScriptedAlchemy/tracedecay/commit/fcb5443d5b236816ec2c5814a1df742a014d4c12))
* **daemon:** join bounded hook cycle workers ([1f9e429](https://github.com/ScriptedAlchemy/tracedecay/commit/1f9e429bc7ee04cee0ea3a5fdc5f42563afbb9a1))
* **daemon:** join project-open background leases ([a8503ee](https://github.com/ScriptedAlchemy/tracedecay/commit/a8503ee761789314afae49178c052e86c35de06e))
* **daemon:** join reconciliation workers before closing retained graphs ([59b3760](https://github.com/ScriptedAlchemy/tracedecay/commit/59b37600047d2abc5909275986c1f00eb85055c6))
* **daemon:** join session runtime terminal tasks ([4ba8be4](https://github.com/ScriptedAlchemy/tracedecay/commit/4ba8be4fbf2e76bcd58a3ed6b02690555d8786af))
* **daemon:** keep committed-profile unseated retention retryable ([f45e856](https://github.com/ScriptedAlchemy/tracedecay/commit/f45e85641d3096d9d96793e080d9234b60d6c70e))
* **daemon:** keep the unix socket endpoint within SUN_LEN ([a64e7d6](https://github.com/ScriptedAlchemy/tracedecay/commit/a64e7d6a142d51d88b2582143538a27db0e11b0b))
* **daemon:** latch retirement reaper shutdown wakes ([2567125](https://github.com/ScriptedAlchemy/tracedecay/commit/2567125af033165b3096ee35f69686f660be2ca4))
* **daemon:** mount budget-aware lexical projection build ([906eea1](https://github.com/ScriptedAlchemy/tracedecay/commit/906eea12c5c299b1f57a311c77c9539e9d72ec20))
* **daemon:** preserve exact branch ref identity ([7a721df](https://github.com/ScriptedAlchemy/tracedecay/commit/7a721df17d8ed3d2cf2d94996fb47db37f4fef26))
* **daemon:** preserve exact branch ref identity ([6724e6b](https://github.com/ScriptedAlchemy/tracedecay/commit/6724e6bc2644e230154642f74b4585cd2d58359a))
* **daemon:** preserve semantic retries on no-op ([4467464](https://github.com/ScriptedAlchemy/tracedecay/commit/4467464e28d1baca206b42f36fa24f4b4d84527b))
* **daemon:** propagate terminal runtime shutdown failures ([b7ed3eb](https://github.com/ScriptedAlchemy/tracedecay/commit/b7ed3eb4290ba2d65b81d1001f145024bb8f0bc2))
* **daemon:** quiet vector retention when semantic runtime is unseated ([78509af](https://github.com/ScriptedAlchemy/tracedecay/commit/78509afaccbb21aa99459788a344854ba0c40e0f))
* **daemon:** quiet vector retention when semantic runtime is unseated ([ae3d107](https://github.com/ScriptedAlchemy/tracedecay/commit/ae3d107cb9a1b1d6c5f85ee7ba8c03d815fa44b3))
* **daemon:** release session graph leases at shutdown ([c3907ff](https://github.com/ScriptedAlchemy/tracedecay/commit/c3907ffbe0f99818842966e4e0ea411c965b915d))
* **daemon:** release session graph leases at shutdown ([b6001dd](https://github.com/ScriptedAlchemy/tracedecay/commit/b6001ddf8d1b7cd10934b54360332aa7710d21cd))
* **daemon:** release session sync stores at shutdown ([3a1b00a](https://github.com/ScriptedAlchemy/tracedecay/commit/3a1b00af3cfd73430366975fba8792bc446b080e))
* **daemon:** release session sync stores at shutdown ([d2816ed](https://github.com/ScriptedAlchemy/tracedecay/commit/d2816ed54899a775d0be6e56ce6b1d0e59228a48))
* **daemon:** release telemetry clients at shutdown ([725e30b](https://github.com/ScriptedAlchemy/tracedecay/commit/725e30b59920a783fe79179fc64455768833f986))
* **daemon:** remount scout producer path on settings revision drift ([d630d1e](https://github.com/ScriptedAlchemy/tracedecay/commit/d630d1e458366eb699cb8659c719dff5da55b3fe))
* **daemon:** reserve scheduler retirement after admission ([41fe56b](https://github.com/ScriptedAlchemy/tracedecay/commit/41fe56b0069e761668de86fb19c500bbb0d08863))
* **daemon:** retain session sync tasks through shutdown ([04da6df](https://github.com/ScriptedAlchemy/tracedecay/commit/04da6dfc9015bcba31bba5741792f8b52cfc2c7e))
* **daemon:** retain timed-out shutdown runner ownership ([c605133](https://github.com/ScriptedAlchemy/tracedecay/commit/c6051338c4319e4078debe20b9896bcf2b3f2b9a))
* **daemon:** Scout P1 follow-up after [#521](https://github.com/ScriptedAlchemy/tracedecay/issues/521) ([d6a273c](https://github.com/ScriptedAlchemy/tracedecay/commit/d6a273c94317274fe3f66d7926b8c38a1e976bf6))
* **daemon:** skip redundant graph activation ([1678492](https://github.com/ScriptedAlchemy/tracedecay/commit/167849236b4515871360c5fecd5d16b17cc981ee))
* **daemon:** skip redundant graph activation ([214781f](https://github.com/ScriptedAlchemy/tracedecay/commit/214781f4e9195f7c1352fbd6f40afe0a020200e0))
* **daemon:** stable first-index on empty profiles (discovery deferral, real init reconcile, accept/SUN_LEN hardening) ([5259f5b](https://github.com/ScriptedAlchemy/tracedecay/commit/5259f5b03f24b73c1d27587291ee2f9399adb185))
* **daemon:** survive transient accept errors instead of exiting ([ea0eda9](https://github.com/ScriptedAlchemy/tracedecay/commit/ea0eda9ec7b5795ab8517d0fc5814fe710f285f5))
* **global-db:** restore measured WAL reclaim to registered checkpoint ([28135a5](https://github.com/ScriptedAlchemy/tracedecay/commit/28135a5dc50976eb77a3e2e6aae00c4e313dffdc))
* **global-db:** restore measured WAL reclaim to registered checkpoint (Plan 38 §6) ([dc3e3f8](https://github.com/ScriptedAlchemy/tracedecay/commit/dc3e3f83a4fc3aab9976361120cffe61c39f64c7))
* **graph-db:** bind cheap re-seat to an exact dependency digest ([c9cf5d4](https://github.com/ScriptedAlchemy/tracedecay/commit/c9cf5d4459cce8d201852ea944f7cef40569e06b))
* **graph-db:** bind reseat to its generation and single-proof admit ([7669346](https://github.com/ScriptedAlchemy/tracedecay/commit/7669346180f37d4c3a3cceb7c37229a8dab679cf))
* **graph-db:** bound generation retirement pages ([11c6fe4](https://github.com/ScriptedAlchemy/tracedecay/commit/11c6fe48555d0fe1362d5dffa8c25f58b72c5f76))
* **graph-db:** canonicalize operation paths before identity checks ([001a243](https://github.com/ScriptedAlchemy/tracedecay/commit/001a243a35ab8355b03af8f2b20bfc8559de2c21))
* **graph-db:** index vectors introduced by later pages ([6869898](https://github.com/ScriptedAlchemy/tracedecay/commit/68698986cee6e56d3a0250b108a30b2d140be795))
* **graph-db:** keep hydrate digest off the snapshot gate ([5505ec0](https://github.com/ScriptedAlchemy/tracedecay/commit/5505ec0aab79c74cc130de91e7cb4d3b4c06ad1d))
* **graph-db:** scale batch bound and keep budget identity ([2af6170](https://github.com/ScriptedAlchemy/tracedecay/commit/2af6170194a417e3f7d4819cce5fa5e31fb40004))
* **graph-db:** seat live activation after Plan 39 ([0c8373f](https://github.com/ScriptedAlchemy/tracedecay/commit/0c8373fca162d0305e78333bbd92cecb2164a2f0))
* **graph-db:** seat live activation after Plan 39 ([b1741aa](https://github.com/ScriptedAlchemy/tracedecay/commit/b1741aa60b60b30b44c80bcb95370eefcfe60e3d))
* **graph-db:** stage generations in bounded pages ([eb841f7](https://github.com/ScriptedAlchemy/tracedecay/commit/eb841f70d2560526a46f1452a8ac405273ef5b6c))
* **hooks:** index bundled work and workflow skills for cursor ([41e17ee](https://github.com/ScriptedAlchemy/tracedecay/commit/41e17ee2831068d96a6bf584e42ae1fff56859bf))
* **hooks:** keep contended ledger locks typed as busy on windows ([c786587](https://github.com/ScriptedAlchemy/tracedecay/commit/c786587b675b9e9a9f4f0cdc4b211270b5ff7223))
* **hooks:** keep transient spool validation failures typed as io ([0b5c91d](https://github.com/ScriptedAlchemy/tracedecay/commit/0b5c91ddb47710e720f4fd57c8267e012e102cb3))
* **hooks:** refuse non-private existing spool roots ([9cd8732](https://github.com/ScriptedAlchemy/tracedecay/commit/9cd8732a60e4d82a9661aaf37e23b81e8d957bc4))
* **lint:** clear pedantic debt in merged daemon and migrate paths ([6c9a4a2](https://github.com/ScriptedAlchemy/tracedecay/commit/6c9a4a245e5077a493780b3ac88f33787fa21cd5))
* **metadata:** align product release authorities ([92491d8](https://github.com/ScriptedAlchemy/tracedecay/commit/92491d8a89de30e1d3f38fd54486784fb8efe889))
* **observation:** accept bound Codex source revisions ([62ab4c0](https://github.com/ScriptedAlchemy/tracedecay/commit/62ab4c00378cdcdf9a2d0259a3da23a670dbd8f5))
* **observation:** accept semantic anchor replay ([9d6586c](https://github.com/ScriptedAlchemy/tracedecay/commit/9d6586c13feb1233c5ae1a38a50680f8ff14ae72))
* **observation:** converge canonical payload revisions ([fcb452c](https://github.com/ScriptedAlchemy/tracedecay/commit/fcb452c4e1e8039bb3482684bd4d1df1584873dd))
* **observation:** preserve store failure reasons ([328d0b1](https://github.com/ScriptedAlchemy/tracedecay/commit/328d0b1028bcf38ad6119ccfb428ae4dffa06a2e))
* **privacy:** classify ambiguous LCM JSON as quarantine, not receipt construction ([31648fb](https://github.com/ScriptedAlchemy/tracedecay/commit/31648fbb0b82da37431c3e74fadc3d4fdd41d79c))
* **privacy:** close the remaining Codex P1 gaps after [#522](https://github.com/ScriptedAlchemy/tracedecay/issues/522) merged ([fa9c631](https://github.com/ScriptedAlchemy/tracedecay/commit/fa9c6318b3305039893ffa6a13acc8c2e1adb259))
* **privacy:** derive PartialEq for DetectionError ([fd69979](https://github.com/ScriptedAlchemy/tracedecay/commit/fd6997958af9801d7683d52bb8efb2e8cccc7904))
* **privacy:** derive PartialEq for DetectionError ([71d994f](https://github.com/ScriptedAlchemy/tracedecay/commit/71d994fbfc540774c1c7bb452ac909837edee549))
* **privacy:** derive PartialEq for DetectionError ([3cfb111](https://github.com/ScriptedAlchemy/tracedecay/commit/3cfb111c6d0eb5c4da71854de0e30948ff4e4e97))
* **privacy:** preserve sensitive-field quarantine ([4842360](https://github.com/ScriptedAlchemy/tracedecay/commit/4842360b52f1567e27814a02c7ec0527416491d3))
* **privacy:** prove and sweep superseded payload purges ([69354d2](https://github.com/ScriptedAlchemy/tracedecay/commit/69354d2ef640ecab06fdf980df25cf2b670e672d))
* **privacy:** purge detector-flagged superseded payloads on correction ([592de04](https://github.com/ScriptedAlchemy/tracedecay/commit/592de04a7122506c045d24aced9e5bfcfee70b4f))
* **privacy:** quarantine LCM credential-bearing keys instead of Receipt ([dbf8192](https://github.com/ScriptedAlchemy/tracedecay/commit/dbf8192255d3d39c4133e05bbd443bfd9e13fb81))
* **privacy:** quarantine LCM credential-bearing keys instead of Receipt ([5ce4db9](https://github.com/ScriptedAlchemy/tracedecay/commit/5ce4db9755e2c37f074f121c4ed4ab870cba8b1d))
* **privacy:** quarantine LCM credential-bearing keys instead of Receipt ([fdf163d](https://github.com/ScriptedAlchemy/tracedecay/commit/fdf163d578fbdd8889e3d6af9dedfab60421484c))
* **privacy:** route non-JSON key quarantines to CredentialKeyQuarantine ([0103cff](https://github.com/ScriptedAlchemy/tracedecay/commit/0103cffc906385c8a28153d559cd9a4747be02a0))
* **privacy:** route non-JSON key quarantines to CredentialKeyQuarantine ([ae73d9a](https://github.com/ScriptedAlchemy/tracedecay/commit/ae73d9a5a0265929ec7527b021d0e0745dadc2ef))
* **privacy:** route non-JSON key quarantines to CredentialKeyQuarantine ([2d1137a](https://github.com/ScriptedAlchemy/tracedecay/commit/2d1137ae36b15d6661193df23b637df737e42130))
* **privacy:** scan labels and drain retained statuses ([a19bc5a](https://github.com/ScriptedAlchemy/tracedecay/commit/a19bc5a11597bf22a1c3b6aea39d9f7f9a73e651))
* **privacy:** split credential-key quarantine Display ([c79d5c5](https://github.com/ScriptedAlchemy/tracedecay/commit/c79d5c515e1e9790eb9f2ccd3b41ec193b023a33))
* **privacy:** split credential-key quarantine Display ([da5cd31](https://github.com/ScriptedAlchemy/tracedecay/commit/da5cd31a599ad62c0a399176075a6cc7b4697bb4))
* **privacy:** split credential-key quarantine Display ([bce2bf5](https://github.com/ScriptedAlchemy/tracedecay/commit/bce2bf5bb665528f11f0bec82aac0a9b5524c142))
* **projection:** key Claude outputs by row identity ([49acab5](https://github.com/ScriptedAlchemy/tracedecay/commit/49acab5e929a31baa8e76861c2a7c0d3a5b0b407))
* **projection:** retire v4 output ownership atomically ([77efae8](https://github.com/ScriptedAlchemy/tracedecay/commit/77efae8819cb4509614e6b70337cfbf7e059bff6))
* **query:** bound omitted semantic and lexical deadlines ([6e32b35](https://github.com/ScriptedAlchemy/tracedecay/commit/6e32b3516002dd430d849c93deb3f5156d517585))
* **query:** cheaper exact-flat retain + deadline backstop ([8fa116b](https://github.com/ScriptedAlchemy/tracedecay/commit/8fa116bd189d7fc90b2b471f7a4ac052a8035d90))
* **query:** drop Plan 20 framing on budget deadline overrides ([b53812c](https://github.com/ScriptedAlchemy/tracedecay/commit/b53812cbea7d4645e5f3335022e67d4fa62460c2))
* **query:** enforce deadlines across full scans ([ce0b96c](https://github.com/ScriptedAlchemy/tracedecay/commit/ce0b96c72d8a478a00f5e4ef24ccd080090be566))
* **query:** let request budgets override crate deadline fallbacks ([95840eb](https://github.com/ScriptedAlchemy/tracedecay/commit/95840eb072aaa7df3a0258f7fe127ac98b84391e))
* **query:** materialize only retained exact-flat rows ([c1b9e05](https://github.com/ScriptedAlchemy/tracedecay/commit/c1b9e05437e4c0b1ed5e685fb3c643dafae44239))
* **query:** remove unwired lexical budget constructors ([af33753](https://github.com/ScriptedAlchemy/tracedecay/commit/af3375342fbc3280953cbc7e7bb9e28ad78601bd))
* **query:** restore new_admitted_with_budget for daemon mount ([19e3bd7](https://github.com/ScriptedAlchemy/tracedecay/commit/19e3bd7483b56df39c848faa850851b7c74dd816))
* **release:** canonicalize runtime fixture paths ([68b2c34](https://github.com/ScriptedAlchemy/tracedecay/commit/68b2c349be14fd75bb121f10268f1d9cac2d4f91))
* **release:** include Linux runtime notices ([961d555](https://github.com/ScriptedAlchemy/tracedecay/commit/961d5557622d606e40ef192200901f7cd369642a))
* **release:** make beta builders portable ([1116410](https://github.com/ScriptedAlchemy/tracedecay/commit/11164103fd95956315619fa03628ed2187ae1dd0))
* **release:** make harnesses portable on Windows ([f8d457e](https://github.com/ScriptedAlchemy/tracedecay/commit/f8d457e3765964d9320176a612e504a391740f1e))
* **release:** prevent beta lockfile races ([28177d3](https://github.com/ScriptedAlchemy/tracedecay/commit/28177d3303277dfe03631afe5c8223f4b2e6efa5))
* **release:** ship portable Linux inference runtime ([8585bf7](https://github.com/ScriptedAlchemy/tracedecay/commit/8585bf738263370876835d71cea575379d0c7224))
* **release:** use cross-platform Python runtime ([cc22f04](https://github.com/ScriptedAlchemy/tracedecay/commit/cc22f04a5b5a8dbc04239d0d4f1b6c213d5effea))
* **release:** validate beta source before Rust setup ([adecaa0](https://github.com/ScriptedAlchemy/tracedecay/commit/adecaa0eaa37dad94deb2e8063c49530c5c08699))
* **runtime-core:** interrupt WAL folds on cancellation ([ac8356b](https://github.com/ScriptedAlchemy/tracedecay/commit/ac8356bf86332d634dbebeeea331c4408e66a822))
* **runtime-core:** interrupt WAL folds on cancellation ([93ce096](https://github.com/ScriptedAlchemy/tracedecay/commit/93ce0966a58c2472f3bca177aa787dacf607f8ea))
* **runtime-core:** interrupt WAL folds on cancellation ([262f199](https://github.com/ScriptedAlchemy/tracedecay/commit/262f1998e591eac92b943647db03a2a3c00ffb64))
* **runtime-core:** re-interrupt WAL fold until completion ([c068bc1](https://github.com/ScriptedAlchemy/tracedecay/commit/c068bc1949efd67fd2e8ed2ca78adf0755bf84f1))
* **runtime:** isolate repository discovery from blocking pool ([ca8f06c](https://github.com/ScriptedAlchemy/tracedecay/commit/ca8f06cbc2fdb67d989b52b3bd4db68824360e84))
* **runtime:** keep unavailable authorities scoped ([4c4171a](https://github.com/ScriptedAlchemy/tracedecay/commit/4c4171a73ddaf1b3beb08e23e147434147771cf7))
* **runtime:** prefer repository identity authority ([7267953](https://github.com/ScriptedAlchemy/tracedecay/commit/7267953f67dfd979e4df257228b6e9705527fcaf))
* **rusqlite-runtime:** borrow the LazyLock fixture root as &str in placement tests ([4470547](https://github.com/ScriptedAlchemy/tracedecay/commit/44705476e1e80a070bc1ed50f4549970f56d2032))
* **rusqlite-runtime:** drain admitted writes before maintenance ([51f41f7](https://github.com/ScriptedAlchemy/tracedecay/commit/51f41f77584b0f83ec61cb402defa7d350530699))
* **rusqlite-runtime:** drop unused common module from scope set test binary ([ee4bd75](https://github.com/ScriptedAlchemy/tracedecay/commit/ee4bd75b526d95b8a00b9a11481ba5e139340e33))
* **rusqlite-runtime:** expect unused crate-private drain in lib clippy ([f534aa6](https://github.com/ScriptedAlchemy/tracedecay/commit/f534aa6f973a1ab42e4f8880e3518710fa409bbc))
* **rusqlite-runtime:** gate the test-only maintenance drain wrapper ([7480164](https://github.com/ScriptedAlchemy/tracedecay/commit/7480164ebd5dd67892505048b75f20e9dbc597ff))
* **rusqlite-runtime:** keep exclusive drain crate-private ([3305d58](https://github.com/ScriptedAlchemy/tracedecay/commit/3305d5821beabf62d2b8696adce18969c74aca2d))
* **rusqlite-runtime:** keep exclusive drain crate-private ([e69be29](https://github.com/ScriptedAlchemy/tracedecay/commit/e69be294e70b09c8a7b47c94b95fad100c71624e))
* **rusqlite-runtime:** reject blocked inventory before exclusive drain ([9f726be](https://github.com/ScriptedAlchemy/tracedecay/commit/9f726beeae2d6d87f54ed3e52cd0253fb0a32fac))
* **rusqlite-runtime:** reject blocked inventory before exclusive drain ([25f85d6](https://github.com/ScriptedAlchemy/tracedecay/commit/25f85d6a9e8f9862edcc405d37a20fd4f0c2ef76))
* **rusqlite-runtime:** route attempt worktree root through the platform fixture helper ([89a218c](https://github.com/ScriptedAlchemy/tracedecay/commit/89a218c2aa6467bed5b444575040d979cf7b24dd))
* **rusqlite-runtime:** validate maintenance permit before drain ([0862061](https://github.com/ScriptedAlchemy/tracedecay/commit/0862061d74534fdc015912fa03e59e4f718835e4))
* **rusqlite-runtime:** validate maintenance permit before drain ([d0694e7](https://github.com/ScriptedAlchemy/tracedecay/commit/d0694e7dcece02deadd89bb576dca1353a328442))
* **scout:** keep hook cycles live and retryable ([d9e69f7](https://github.com/ScriptedAlchemy/tracedecay/commit/d9e69f72b8ea6d6f6446f2972a3bd57b39407941))
* **search:** report actual fallback lane coverage ([aa85090](https://github.com/ScriptedAlchemy/tracedecay/commit/aa85090c5fd93e24980932de8ae005d39f3832db))
* **semantic:** keep typed cancel/deadline through pre-install warm ([0b870eb](https://github.com/ScriptedAlchemy/tracedecay/commit/0b870eb7fa204ab6867df2c5fa5a95a31303b499))
* **semantic:** preserve candidate warm interruptions ([fd6ada3](https://github.com/ScriptedAlchemy/tracedecay/commit/fd6ada3c30de3ba62d50050e77648b1cca4438a4))
* **semantic:** warm candidate session before installing serving pointer ([32b5c8f](https://github.com/ScriptedAlchemy/tracedecay/commit/32b5c8fd73b758568587ac8e6b10d5dde227862a))
* **sessions:** accept duplicate receipts on read miss ([a553b08](https://github.com/ScriptedAlchemy/tracedecay/commit/a553b0858068db258e62e66c2ba737b7296ca8ff))
* **sessions:** accept duplicate receipts on read miss ([391212c](https://github.com/ScriptedAlchemy/tracedecay/commit/391212c4ee772294fb8a596336bc8131107155a1))
* **sessions:** avoid queued status for duplicate read miss ([2243cdb](https://github.com/ScriptedAlchemy/tracedecay/commit/2243cdbd0755007611b53b0d09d0314c2a931745))
* **sessions:** block cover-past on observation commit failures ([9430898](https://github.com/ScriptedAlchemy/tracedecay/commit/94308981c94a82a3b6f987df276841dfe026592b))
* **sessions:** block cover-past on observation commit failures ([fcc5a76](https://github.com/ScriptedAlchemy/tracedecay/commit/fcc5a76c789d934f9f614d970dbb11308deb9a8a))
* **sessions:** carry admission retry verdict through jsonl ingest wrap ([42cb37d](https://github.com/ScriptedAlchemy/tracedecay/commit/42cb37dd19b04b89fbab3b503ce6f8ccee92fc85))
* **sessions:** keep admission uncertainty typed ([3b26f3c](https://github.com/ScriptedAlchemy/tracedecay/commit/3b26f3c0fde1df9150efab6a6e848d7e35d7e19e))
* **sessions:** keep duplicate projection status unknown ([451855b](https://github.com/ScriptedAlchemy/tracedecay/commit/451855b76418b05d07dca348041ad99666f65e54))
* **skill:** handle current storage status shape ([2d5bf28](https://github.com/ScriptedAlchemy/tracedecay/commit/2d5bf281343044d88611b2003a6211240c5bdbf1))
* **snapshot:** take available_space from private-fs ([f3a883b](https://github.com/ScriptedAlchemy/tracedecay/commit/f3a883b0a0414beb25f2b5ea7ab7a72f1a1902d5))
* **storage:** conflict only on populated exact-root duplicates ([ed81625](https://github.com/ScriptedAlchemy/tracedecay/commit/ed81625fbaad5706f5d78b781a25305222537c28))
* **storage:** surface split identity when candidates name the exact root ([510eeb3](https://github.com/ScriptedAlchemy/tracedecay/commit/510eeb33af00b4dd725107dd0ff13306c212cfb1))
* **storage:** type windows sidecar lock contention as contended ([3f10bba](https://github.com/ScriptedAlchemy/tracedecay/commit/3f10bba3d6ffe23f6d1d948fe91beba260ca197a))
* **test:** align windows file-semantics tests with pin contracts ([21ae992](https://github.com/ScriptedAlchemy/tracedecay/commit/21ae99245e4b52980c8a07b6a8c20f2fa005a797))
* **test:** calibrate exact-sql test budgets for hosted-runner disks ([8a45607](https://github.com/ScriptedAlchemy/tracedecay/commit/8a45607c2a9a31a676bb478c7633aa180f1bc281))
* **test:** platform roots for run-control and leak-adjudication suites ([ffcbd76](https://github.com/ScriptedAlchemy/tracedecay/commit/ffcbd7647fb6d025ddd100156e1a565699055a4d))
* **test:** resolve cargo at runtime for archived metadata probes ([d0d2733](https://github.com/ScriptedAlchemy/tracedecay/commit/d0d27335a07cdd35a8182be62978a434e9ea58fe))
* **test:** restore shared fixture root helper for application tests ([bcde960](https://github.com/ScriptedAlchemy/tracedecay/commit/bcde9604d26aa48d639481cd93db366a96fa70ce))
* **test:** restore shared fixture root helper for application tests ([0ef259f](https://github.com/ScriptedAlchemy/tracedecay/commit/0ef259f92c97c317b182765377954dfab73b8949))
* **test:** restore shared fixture root helper for application tests ([5002c5d](https://github.com/ScriptedAlchemy/tracedecay/commit/5002c5dac5c767ada414fa5426d82e676bb9151d))
* **test:** widen exact-sql test budgets for linux runner cleanup ([c36e06f](https://github.com/ScriptedAlchemy/tracedecay/commit/c36e06f66c12cbd2e6773c91ddabf836e882d98c))
* **usecases:** cheaper LCM drain yield and idle frontier init ([db0099b](https://github.com/ScriptedAlchemy/tracedecay/commit/db0099bbd436a81998a90e18891ad33525c0b68c))
* **usecases:** gate repeat deterministic-refusal drain warns ([c805f24](https://github.com/ScriptedAlchemy/tracedecay/commit/c805f24505f0b104fb3277f6112cc9be71e20024))
* **usecases:** inline one-line drain skip increment ([3b56552](https://github.com/ScriptedAlchemy/tracedecay/commit/3b56552a0e03e2e6c7ae428834a9a0d159fcc866))
* **usecases:** keep draining after durable sanitization skip ([7f84b9b](https://github.com/ScriptedAlchemy/tracedecay/commit/7f84b9b5ae8ed8c47ab566fe6d87280040e03108))
* **usecases:** keep durable refusal diagnostics quiet ([482286a](https://github.com/ScriptedAlchemy/tracedecay/commit/482286a723e69a91f3cdc90f150eb9cd6c4e4d6e))
* **usecases:** make the first idle rollup tick immediate ([cfc5450](https://github.com/ScriptedAlchemy/tracedecay/commit/cfc5450fdb3120d32fad1ecce4b833cb182f63c0))
* **usecases:** type drain yield project-call counter ([ae9824b](https://github.com/ScriptedAlchemy/tracedecay/commit/ae9824bfedc960d07e7180c6149fe1b17c245850))


### Performance Improvements

* **cli:** skip install health checks for inspections ([72d1dbb](https://github.com/ScriptedAlchemy/tracedecay/commit/72d1dbb0aabbad7970c06631fa4a5865be4853b4))
* **code-extraction:** borrow source in hot extract walks ([83086bb](https://github.com/ScriptedAlchemy/tracedecay/commit/83086bb74afb8b22d66d7b2267ec28c083939992))
* **code-extraction:** borrow test callee names ([84951b3](https://github.com/ScriptedAlchemy/tracedecay/commit/84951b3cdbe8d2d119e77e13d5f160a7a92da9c1))
* **code-extraction:** cut no-delimiter signatures at the body child ([95c4e4e](https://github.com/ScriptedAlchemy/tracedecay/commit/95c4e4e764f4b515bbc2a4408674f65f78173856))
* **code-index:** cap default indexing workers ([5366a2c](https://github.com/ScriptedAlchemy/tracedecay/commit/5366a2c63b91871f29e1c2e0384c28765094b019))
* **code-index:** release exact admission staging ([a630505](https://github.com/ScriptedAlchemy/tracedecay/commit/a630505fef57bc35bcf29c55383101b446495390))
* **code-index:** share graph publication manifests ([77da1d7](https://github.com/ScriptedAlchemy/tracedecay/commit/77da1d737242205080331c98679cfebcb69b6d94))
* **code-index:** shrink graph publication and adjacency hydration work ([4aca023](https://github.com/ScriptedAlchemy/tracedecay/commit/4aca023289e12f02a3ccbd608896873c986e9545))
* **daemon:** classify launchd service as interactive ([f5c0da2](https://github.com/ScriptedAlchemy/tracedecay/commit/f5c0da27c6bc6c8858b0724d683067d2830e0e93))
* **dashboard-api:** borrow-keyed hit path for LCM display cache ([074eb21](https://github.com/ScriptedAlchemy/tracedecay/commit/074eb21e4cb0cda2a0b068f3cc7358ee09188e79))
* **dashboard-api:** bound LCM display token cache ([23f6bfc](https://github.com/ScriptedAlchemy/tracedecay/commit/23f6bfc5f7a02b9563f184059d94c4bebd8591c5))
* **dashboard-api:** serve LCM display token counts from shared cache ([620f091](https://github.com/ScriptedAlchemy/tracedecay/commit/620f0912446b388b2034a67bff881c1a47bebbf4))
* **domain:** share sanitized chunk text clones ([ac94b6b](https://github.com/ScriptedAlchemy/tracedecay/commit/ac94b6b150bce939abc8290daa3b988da09b93d0))
* **graph-db:** skip canonical batch rebuild on stored re-seat ([2d6cd0c](https://github.com/ScriptedAlchemy/tracedecay/commit/2d6cd0cec0b6f27cebc4f2421bdbc6ef6e4c4edd))
* **index:** build text serving across worker passes ([4ce6d31](https://github.com/ScriptedAlchemy/tracedecay/commit/4ce6d312f2e4dda6005b5853ab65067911c3da7c))
* **memory:** scan graph source once per settled reconciliation ([44c8a6b](https://github.com/ScriptedAlchemy/tracedecay/commit/44c8a6ba465555e2611e3e115216fbcc9e37c3ec))
* **query:** compact retained lexical scoring state ([09629c0](https://github.com/ScriptedAlchemy/tracedecay/commit/09629c07e8d29f0ae1b1ff26afcbd617c3bb3c4f))
* **query:** resume lexical projection builds ([4817fab](https://github.com/ScriptedAlchemy/tracedecay/commit/4817fab12abcfeb1a419be54ff0e53f4113873d2))
* **runtime-core:** checkpoint WAL snapshot copies in place ([a9c2abd](https://github.com/ScriptedAlchemy/tracedecay/commit/a9c2abd91a47a97e69acc35d4d70f2c6123fe701))
* **runtime-core:** checkpoint WAL snapshot copies in place ([9eb493e](https://github.com/ScriptedAlchemy/tracedecay/commit/9eb493e80e7fa99e10e9db402e2f00ed3d42d1f7))
* **runtime-core:** checkpoint WAL snapshot copies in place ([d2b83e6](https://github.com/ScriptedAlchemy/tracedecay/commit/d2b83e6414f296b76f0325a4c7d7d7eacd2177a1))
* **semantic:** drop eager member byte hashing from lifecycle authority ([fe90ba8](https://github.com/ScriptedAlchemy/tracedecay/commit/fe90ba88bd6f6954023f13e1974fe0b12f4e6844))

## [0.1.0-beta.28](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.27...v0.1.0-beta.28) (2026-08-21)


### Bug Fixes

* **daemon:** honor graph policy for linked worktrees

## [0.1.0-beta.27](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.26...v0.1.0-beta.27) (2026-08-21)


### Bug Fixes

* **projection:** retire v4 output ownership atomically ([77efae8](https://github.com/ScriptedAlchemy/tracedecay/commit/77efae8819cb4509614e6b70337cfbf7e059bff6))

## [0.1.0-beta.26](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.25...v0.1.0-beta.26) (2026-08-21)


### Bug Fixes

* **daemon:** retain session sync tasks through shutdown ([04da6df](https://github.com/ScriptedAlchemy/tracedecay/commit/04da6dfc9015bcba31bba5741792f8b52cfc2c7e))
* **observation:** accept bound Codex source revisions ([62ab4c0](https://github.com/ScriptedAlchemy/tracedecay/commit/62ab4c00378cdcdf9a2d0259a3da23a670dbd8f5))

## [0.1.0-beta.25](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.24...v0.1.0-beta.25) (2026-08-21)


### Performance Improvements

* **domain:** share sanitized chunk text clones ([ac94b6b](https://github.com/ScriptedAlchemy/tracedecay/commit/ac94b6b150bce939abc8290daa3b988da09b93d0))
* **query:** compact retained lexical scoring state ([09629c0](https://github.com/ScriptedAlchemy/tracedecay/commit/09629c07e8d29f0ae1b1ff26afcbd617c3bb3c4f))

## [0.1.0-beta.24](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.23...v0.1.0-beta.24) (2026-08-21)


### Bug Fixes

* **code-index:** refuse graph before retained hydration ([70d091e](https://github.com/ScriptedAlchemy/tracedecay/commit/70d091e7995b92cd79a2b08375099321f1854219))
* **code-index:** update graph policy on remount ([99c50aa](https://github.com/ScriptedAlchemy/tracedecay/commit/99c50aa3c6e9a9d79630fb531eb56f1c6c6a050d))
* **observation:** converge canonical payload revisions ([fcb452c](https://github.com/ScriptedAlchemy/tracedecay/commit/fcb452c4e1e8039bb3482684bd4d1df1584873dd))
* **projection:** key Claude outputs by row identity ([49acab5](https://github.com/ScriptedAlchemy/tracedecay/commit/49acab5e929a31baa8e76861c2a7c0d3a5b0b407))


### Performance Improvements

* **query:** resume lexical projection builds ([4817fab](https://github.com/ScriptedAlchemy/tracedecay/commit/4817fab12abcfeb1a419be54ff0e53f4113873d2))

## [0.1.0-beta.23](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.22...v0.1.0-beta.23) (2026-08-21)


### Bug Fixes

* **config:** converge native graph setting on existing stores ([8c74c58](https://github.com/ScriptedAlchemy/tracedecay/commit/8c74c58dac875f8a03e34be4f69652e676307785))

## [0.1.0-beta.22](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.21...v0.1.0-beta.22) (2026-08-21)


### Bug Fixes

* **claude:** separate row and message identities ([b785e63](https://github.com/ScriptedAlchemy/tracedecay/commit/b785e6327acefbfa8ccda55fbb994b699a0067ec))
* **code-index:** reclaim graph manifest memo ([0dcdd8f](https://github.com/ScriptedAlchemy/tracedecay/commit/0dcdd8f09df6e6bc550594fe9c4e771950473d65))
* **code-index:** serve text when graph budget is refused ([10745a1](https://github.com/ScriptedAlchemy/tracedecay/commit/10745a1e2e109f30b2226c9d24cb1e159ead0cd7))
* **cursor:** stabilize canonical observation context ([cf4868a](https://github.com/ScriptedAlchemy/tracedecay/commit/cf4868acf9cb0f0df38c9702abdd359ec9755195))


### Performance Improvements

* **daemon:** classify launchd service as interactive ([f5c0da2](https://github.com/ScriptedAlchemy/tracedecay/commit/f5c0da27c6bc6c8858b0724d683067d2830e0e93))

## [0.1.0-beta.21](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.20...v0.1.0-beta.21) (2026-08-21)


### Bug Fixes

* **runtime:** prefer repository identity authority ([7267953](https://github.com/ScriptedAlchemy/tracedecay/commit/7267953f67dfd979e4df257228b6e9705527fcaf))

## [0.1.0-beta.20](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.19...v0.1.0-beta.20) (2026-08-21)


### Bug Fixes

* **agent-hosts:** recover versioned registration paths ([bda88ee](https://github.com/ScriptedAlchemy/tracedecay/commit/bda88ee2825694a1eedc256e51e8dfd6c043630f))

## [0.1.0-beta.19](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.18...v0.1.0-beta.19) (2026-08-21)


### Bug Fixes

* **agent-hosts:** preserve multicall interpreter name ([1f50ffd](https://github.com/ScriptedAlchemy/tracedecay/commit/1f50ffdbaf9808d1f951a51f0c18eff1eea9e383))

## [0.1.0-beta.18](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.17...v0.1.0-beta.18) (2026-08-21)


### Bug Fixes

* **daemon:** release session graph leases at shutdown ([b6001dd](https://github.com/ScriptedAlchemy/tracedecay/commit/b6001ddf8d1b7cd10934b54360332aa7710d21cd))
* **daemon:** release session sync stores at shutdown ([d2816ed](https://github.com/ScriptedAlchemy/tracedecay/commit/d2816ed54899a775d0be6e56ce6b1d0e59228a48))
* **daemon:** join project-open background leases ([a8503ee](https://github.com/ScriptedAlchemy/tracedecay/commit/a8503ee761789314afae49178c052e86c35de06e))
* **daemon:** propagate terminal runtime shutdown failures ([b7ed3eb](https://github.com/ScriptedAlchemy/tracedecay/commit/b7ed3eb4290ba2d65b81d1001f145024bb8f0bc2))
* **daemon:** drain terminal graph owner states ([a0310e6](https://github.com/ScriptedAlchemy/tracedecay/commit/a0310e6a8b3a8eadd99a51be812d0ff51c6f748f))
* **daemon:** join active work attempt processes ([f221dc7](https://github.com/ScriptedAlchemy/tracedecay/commit/f221dc776d04053324e1e25671baa83f0fefb327))
* **daemon:** join bounded hook cycle workers ([1f9e429](https://github.com/ScriptedAlchemy/tracedecay/commit/1f9e429bc7ee04cee0ea3a5fdc5f42563afbb9a1))
* **daemon:** latch retirement reaper shutdown wakes ([2567125](https://github.com/ScriptedAlchemy/tracedecay/commit/2567125af033165b3096ee35f69686f660be2ca4))
* **daemon:** reserve scheduler retirement after admission ([41fe56b](https://github.com/ScriptedAlchemy/tracedecay/commit/41fe56b0069e761668de86fb19c500bbb0d08863))
* **daemon:** bound shutdown coordinator receipts ([7c11144](https://github.com/ScriptedAlchemy/tracedecay/commit/7c11144364f8a248fad4f55d2a9598cddff7be8f))
* **daemon:** retain timed-out shutdown runner ownership ([c605133](https://github.com/ScriptedAlchemy/tracedecay/commit/c6051338c4319e4078debe20b9896bcf2b3f2b9a))

## [0.1.0-beta.17](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.16...v0.1.0-beta.17) (2026-08-21)


### Bug Fixes

* **daemon:** join session runtime terminal tasks ([4ba8be4](https://github.com/ScriptedAlchemy/tracedecay/commit/4ba8be4fbf2e76bcd58a3ed6b02690555d8786af))
* **daemon:** release telemetry clients at shutdown ([725e30b](https://github.com/ScriptedAlchemy/tracedecay/commit/725e30b59920a783fe79179fc64455768833f986))

## [0.1.0-beta.16](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.15...v0.1.0-beta.16) (2026-08-21)


### Bug Fixes

* **daemon:** release session graph leases at shutdown ([c3907ff](https://github.com/ScriptedAlchemy/tracedecay/commit/c3907ffbe0f99818842966e4e0ea411c965b915d))
* **daemon:** release session sync stores at shutdown ([3a1b00a](https://github.com/ScriptedAlchemy/tracedecay/commit/3a1b00af3cfd73430366975fba8792bc446b080e))

## [0.1.0-beta.15](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.14...v0.1.0-beta.15) (2026-08-21)


### Bug Fixes

* **cli:** classify read-only startup policy ([bcd937a](https://github.com/ScriptedAlchemy/tracedecay/commit/bcd937a5943cfd72f0b4d0c55127a97eff4c727f))
* **daemon:** preserve exact branch ref identity ([6724e6b](https://github.com/ScriptedAlchemy/tracedecay/commit/6724e6bc2644e230154642f74b4585cd2d58359a))
* **graph-db:** bound generation retirement pages ([11c6fe4](https://github.com/ScriptedAlchemy/tracedecay/commit/11c6fe48555d0fe1362d5dffa8c25f58b72c5f76))
* **graph-db:** index vectors introduced by later pages ([6869898](https://github.com/ScriptedAlchemy/tracedecay/commit/68698986cee6e56d3a0250b108a30b2d140be795))
* **observation:** accept semantic anchor replay ([9d6586c](https://github.com/ScriptedAlchemy/tracedecay/commit/9d6586c13feb1233c5ae1a38a50680f8ff14ae72))

## [0.1.0-beta.14](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.13...v0.1.0-beta.14) (2026-08-21)


### Bug Fixes

* **agent-hosts:** gate receiptless adoption on explicit authority ([6b07061](https://github.com/ScriptedAlchemy/tracedecay/commit/6b07061ad26376437f058a95a8c399b3ab71ec36))
* **agent-hosts:** grant Claude plugin wildcard ([fbf65bf](https://github.com/ScriptedAlchemy/tracedecay/commit/fbf65bf6f2eceb577606979d8dea53f4e21914a7))
* **agent-hosts:** report usable ownership recovery ([9c7ae7d](https://github.com/ScriptedAlchemy/tracedecay/commit/9c7ae7d27823031f41763301fe4faa28c0794dd0))
* **cli:** require confirmed host adoption ([a275cc5](https://github.com/ScriptedAlchemy/tracedecay/commit/a275cc5b0c63ca2b8df5cde4209d6bb4dd1d2481))
* **cli:** skip install checks for nested inspections ([89c1951](https://github.com/ScriptedAlchemy/tracedecay/commit/89c195195146808ff75a33ea7e330c7a2e21be49))
* **code-index:** fail closed on late ceiling install ([63b012c](https://github.com/ScriptedAlchemy/tracedecay/commit/63b012ccaf3496532927edade960f364f57e02de))
* **code-index:** honor daemon worker ceiling ([bf8f4fd](https://github.com/ScriptedAlchemy/tracedecay/commit/bf8f4fd15e9196364a8352a97bf1324761a10e3e))
* **code-index:** serialize worker ceiling setup ([3b371c6](https://github.com/ScriptedAlchemy/tracedecay/commit/3b371c6490dca83728a0d46a8daf9378f1b8a3fc))
* **graph-db:** stage generations in bounded pages ([eb841f7](https://github.com/ScriptedAlchemy/tracedecay/commit/eb841f70d2560526a46f1452a8ac405273ef5b6c))
* **observation:** preserve store failure reasons ([328d0b1](https://github.com/ScriptedAlchemy/tracedecay/commit/328d0b1028bcf38ad6119ccfb428ae4dffa06a2e))

## [0.1.0-beta.13](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.12...v0.1.0-beta.13) (2026-08-21)


### Bug Fixes

* **agent-hosts:** adopt receiptless cataloged deploys on install/update ([8c82f0d](https://github.com/ScriptedAlchemy/tracedecay/commit/8c82f0dd641448f64ac65a566ac72d79cb767316))
* **build:** satisfy Rust 1.97 Clippy policy ([4926a59](https://github.com/ScriptedAlchemy/tracedecay/commit/4926a5939390bb721fe1e6ed5a5318be654d88da))
* **cli:** forward receiptless adoption authority ([e2b173e](https://github.com/ScriptedAlchemy/tracedecay/commit/e2b173e8487721178c94848a9cbbef37e9182a5e))
* **cli:** prevent implicit host repairs ([a762092](https://github.com/ScriptedAlchemy/tracedecay/commit/a76209206e586391998e158ee6f227a0625db451))
* **cli:** update explicit reinstall test imports ([6424fd0](https://github.com/ScriptedAlchemy/tracedecay/commit/6424fd02f36dfd1570f69e5173516bdce78c58b5))
* **daemon:** preserve semantic retries on no-op ([4467464](https://github.com/ScriptedAlchemy/tracedecay/commit/4467464e28d1baca206b42f36fa24f4b4d84527b))
* **daemon:** skip redundant graph activation ([1678492](https://github.com/ScriptedAlchemy/tracedecay/commit/167849236b4515871360c5fecd5d16b17cc981ee))
* **daemon:** skip redundant graph activation ([214781f](https://github.com/ScriptedAlchemy/tracedecay/commit/214781f4e9195f7c1352fbd6f40afe0a020200e0))
* **sessions:** accept duplicate receipts on read miss ([a553b08](https://github.com/ScriptedAlchemy/tracedecay/commit/a553b0858068db258e62e66c2ba737b7296ca8ff))
* **sessions:** accept duplicate receipts on read miss ([391212c](https://github.com/ScriptedAlchemy/tracedecay/commit/391212c4ee772294fb8a596336bc8131107155a1))
* **sessions:** avoid queued status for duplicate read miss ([2243cdb](https://github.com/ScriptedAlchemy/tracedecay/commit/2243cdbd0755007611b53b0d09d0314c2a931745))
* **sessions:** keep duplicate projection status unknown ([451855b](https://github.com/ScriptedAlchemy/tracedecay/commit/451855b76418b05d07dca348041ad99666f65e54))


### Performance Improvements

* **code-index:** release exact admission staging ([a630505](https://github.com/ScriptedAlchemy/tracedecay/commit/a630505fef57bc35bcf29c55383101b446495390))
* **code-index:** share graph publication manifests ([77da1d7](https://github.com/ScriptedAlchemy/tracedecay/commit/77da1d737242205080331c98679cfebcb69b6d94))

## [0.1.0-beta.12](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.11...v0.1.0-beta.12) (2026-08-21)


### Bug Fixes

* **cli:** request the code-index reconcile init reports ([2e066ad](https://github.com/ScriptedAlchemy/tracedecay/commit/2e066ad0f92f934cf14e5ce294158c1a453ad2fe))
* **daemon:** defer slow repository discovery instead of failing open ([39bbac1](https://github.com/ScriptedAlchemy/tracedecay/commit/39bbac1180d5152f30f48f0e9d67ec08117724e3))
* **daemon:** harden first-index recovery ([a4e47ba](https://github.com/ScriptedAlchemy/tracedecay/commit/a4e47ba0964ed4326d17f3a08a7b8dfc6ad85cd3))
* **daemon:** keep the unix socket endpoint within SUN_LEN ([a64e7d6](https://github.com/ScriptedAlchemy/tracedecay/commit/a64e7d6a142d51d88b2582143538a27db0e11b0b))
* **daemon:** stable first-index on empty profiles (discovery deferral, real init reconcile, accept/SUN_LEN hardening) ([5259f5b](https://github.com/ScriptedAlchemy/tracedecay/commit/5259f5b03f24b73c1d27587291ee2f9399adb185))
* **daemon:** survive transient accept errors instead of exiting ([ea0eda9](https://github.com/ScriptedAlchemy/tracedecay/commit/ea0eda9ec7b5795ab8517d0fc5814fe710f285f5))


### Performance Improvements

* **code-index:** cap default indexing workers ([5366a2c](https://github.com/ScriptedAlchemy/tracedecay/commit/5366a2c63b91871f29e1c2e0384c28765094b019))

## [0.1.0-beta.11](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.10...v0.1.0-beta.11) (2026-08-20)


### Bug Fixes

* **daemon:** keep committed-profile unseated retention retryable ([f45e856](https://github.com/ScriptedAlchemy/tracedecay/commit/f45e85641d3096d9d96793e080d9234b60d6c70e))
* **daemon:** quiet vector retention when semantic runtime is unseated ([78509af](https://github.com/ScriptedAlchemy/tracedecay/commit/78509afaccbb21aa99459788a344854ba0c40e0f))
* **runtime:** isolate repository discovery from blocking pool ([ca8f06c](https://github.com/ScriptedAlchemy/tracedecay/commit/ca8f06cbc2fdb67d989b52b3bd4db68824360e84))

## [0.1.0-beta.10](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.9...v0.1.0-beta.10) (2026-08-20)


### Features

* **agent-hosts:** auto-trust Codex managed hooks on install and update ([dbed6d3](https://github.com/ScriptedAlchemy/tracedecay/commit/dbed6d3f18d7a9651d6f790db000088de79d3680))
* **agent-hosts:** auto-trust Codex managed hooks on install and update ([83be52d](https://github.com/ScriptedAlchemy/tracedecay/commit/83be52d382d6f14219063b6a681460de964a8926))


### Bug Fixes

* **agent-hosts:** preserve original mode on host config backups ([f4fbdcb](https://github.com/ScriptedAlchemy/tracedecay/commit/f4fbdcb078b7aea7126490ca813a1da31c14f6dd))
* **agent-hosts:** sync Codex hook trust in activation, prune on removal ([21fdaa0](https://github.com/ScriptedAlchemy/tracedecay/commit/21fdaa073d8a32067a33ad976f9576eacd38c06c))

## [0.1.0-beta.9](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.8...v0.1.0-beta.9) (2026-08-20)


### Bug Fixes

* **release:** prevent beta lockfile races ([28177d3](https://github.com/ScriptedAlchemy/tracedecay/commit/28177d3303277dfe03631afe5c8223f4b2e6efa5))

## [0.1.0-beta.8](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.7...v0.1.0-beta.8) (2026-08-20)


### Bug Fixes

* **release:** make harnesses portable on Windows ([f8d457e](https://github.com/ScriptedAlchemy/tracedecay/commit/f8d457e3765964d9320176a612e504a391740f1e))

## [0.1.0-beta.7](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.6...v0.1.0-beta.7) (2026-08-20)


### Bug Fixes

* **release:** canonicalize runtime fixture paths ([68b2c34](https://github.com/ScriptedAlchemy/tracedecay/commit/68b2c349be14fd75bb121f10268f1d9cac2d4f91))

## [0.1.0-beta.6](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.5...v0.1.0-beta.6) (2026-08-20)


### Bug Fixes

* **release:** include Linux runtime notices ([961d555](https://github.com/ScriptedAlchemy/tracedecay/commit/961d5557622d606e40ef192200901f7cd369642a))

## [0.1.0-beta.5](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.4...v0.1.0-beta.5) (2026-08-20)


### Bug Fixes

* **release:** ship portable Linux inference runtime ([8585bf7](https://github.com/ScriptedAlchemy/tracedecay/commit/8585bf738263370876835d71cea575379d0c7224))

## [0.1.0-beta.4](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.3...v0.1.0-beta.4) (2026-08-20)


### Bug Fixes

* **release:** use cross-platform Python runtime ([cc22f04](https://github.com/ScriptedAlchemy/tracedecay/commit/cc22f04a5b5a8dbc04239d0d4f1b6c213d5effea))
* **release:** validate beta source before Rust setup ([adecaa0](https://github.com/ScriptedAlchemy/tracedecay/commit/adecaa0eaa37dad94deb2e8063c49530c5c08699))

## [0.1.0-beta.3](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.2...v0.1.0-beta.3) (2026-08-20)


### Features

* **automation:** make session-evidence budget backoff window configurable ([1524f03](https://github.com/ScriptedAlchemy/tracedecay/commit/1524f032cca7ac9661a25f721f39acd166563e4d))
* **automation:** typed session-evidence budget backoff for scheduler skips ([dd5b677](https://github.com/ScriptedAlchemy/tracedecay/commit/dd5b6779c770cdd6e25240e35fd3d5c9a1bd8552))
* **private-fs:** mount quota-aware available_space ([747999e](https://github.com/ScriptedAlchemy/tracedecay/commit/747999e9164de414916e0652af4ea1bc874b8f2a))
* **private-fs:** mount quota-aware available_space ([1edb427](https://github.com/ScriptedAlchemy/tracedecay/commit/1edb42763004990b019cd7f57fcccebd517864a4))
* **rusqlite-runtime:** expose exclusive maintenance checkpoint port ([f8de48d](https://github.com/ScriptedAlchemy/tracedecay/commit/f8de48d0c9ef50f2f680c6b3eaf2a1f7b2504152))
* **rusqlite-runtime:** expose exclusive maintenance checkpoint port ([6eb16dd](https://github.com/ScriptedAlchemy/tracedecay/commit/6eb16dd6dd3c3c5808218f34d364dc2f84ba9ae1))
* **rusqlite-runtime:** expose exclusive maintenance checkpoint port ([a13a7f4](https://github.com/ScriptedAlchemy/tracedecay/commit/a13a7f463f47b35eb79e7d08d85b29889aec766b))


### Bug Fixes

* **agent-hosts:** retain profile memory graph port in user harness ([ef23c7c](https://github.com/ScriptedAlchemy/tracedecay/commit/ef23c7c153e0a470e6bee3c1f5f8aa09a68f9ded))
* **application:** bind session evidence budget suppressed label ([320464f](https://github.com/ScriptedAlchemy/tracedecay/commit/320464f2bc5101f2582d37f4c70eb9fdfc1d2697))
* **application:** return typed work-catalog identity failures ([0398bb4](https://github.com/ScriptedAlchemy/tracedecay/commit/0398bb4081db1eb32c90d9587590a31152978179))
* **automation:** dedicate suppressed-tick skip reason and reject zero window ([fbf12e2](https://github.com/ScriptedAlchemy/tracedecay/commit/fbf12e2076739cd62f2d4f198ffc0279279352d4))
* **automation:** distinguish budget backoff skips ([d775002](https://github.com/ScriptedAlchemy/tracedecay/commit/d775002d9f5b935f5a732d7d234b10bfe0a5f15f))
* **automation:** preserve budget backoff ordering ([18f1237](https://github.com/ScriptedAlchemy/tracedecay/commit/18f1237cd6572838f13ebb010743692492c98b14))
* **automation:** share evidence budget labels ([7002612](https://github.com/ScriptedAlchemy/tracedecay/commit/70026120a4967e1db541a486829066cf32e8c2e5))
* **build:** preserve lean feature compilation ([060046f](https://github.com/ScriptedAlchemy/tracedecay/commit/060046fc1bd2e9f554d17d49114cdd239b6300de))
* **cli:** carry the status deadline into daemon tool calls ([dfa752a](https://github.com/ScriptedAlchemy/tracedecay/commit/dfa752a31f79b8edfbf7d975cbacc5797efac401))
* **code-index:** code-index leftover slice for [#421](https://github.com/ScriptedAlchemy/tracedecay/issues/421), full-scope dispatch, sealed-branch shard key ([fa37dd9](https://github.com/ScriptedAlchemy/tracedecay/commit/fa37dd9779bb31a3d87d8692ba4885436f7f10aa))
* **daemon:** mount budget-aware lexical projection build ([906eea1](https://github.com/ScriptedAlchemy/tracedecay/commit/906eea12c5c299b1f57a311c77c9539e9d72ec20))
* **daemon:** Scout P1 follow-up after [#521](https://github.com/ScriptedAlchemy/tracedecay/issues/521) ([d6a273c](https://github.com/ScriptedAlchemy/tracedecay/commit/d6a273c94317274fe3f66d7926b8c38a1e976bf6))
* **global-db:** restore measured WAL reclaim to registered checkpoint ([28135a5](https://github.com/ScriptedAlchemy/tracedecay/commit/28135a5dc50976eb77a3e2e6aae00c4e313dffdc))
* **global-db:** restore measured WAL reclaim to registered checkpoint (Plan 38 §6) ([dc3e3f8](https://github.com/ScriptedAlchemy/tracedecay/commit/dc3e3f83a4fc3aab9976361120cffe61c39f64c7))
* **graph-db:** bind cheap re-seat to an exact dependency digest ([c9cf5d4](https://github.com/ScriptedAlchemy/tracedecay/commit/c9cf5d4459cce8d201852ea944f7cef40569e06b))
* **graph-db:** bind reseat to its generation and single-proof admit ([7669346](https://github.com/ScriptedAlchemy/tracedecay/commit/7669346180f37d4c3a3cceb7c37229a8dab679cf))
* **graph-db:** keep hydrate digest off the snapshot gate ([5505ec0](https://github.com/ScriptedAlchemy/tracedecay/commit/5505ec0aab79c74cc130de91e7cb4d3b4c06ad1d))
* **graph-db:** seat live activation after Plan 39 ([0c8373f](https://github.com/ScriptedAlchemy/tracedecay/commit/0c8373fca162d0305e78333bbd92cecb2164a2f0))
* **graph-db:** seat live activation after Plan 39 ([b1741aa](https://github.com/ScriptedAlchemy/tracedecay/commit/b1741aa60b60b30b44c80bcb95370eefcfe60e3d))
* **hooks:** index bundled work and workflow skills for cursor ([41e17ee](https://github.com/ScriptedAlchemy/tracedecay/commit/41e17ee2831068d96a6bf584e42ae1fff56859bf))
* **hooks:** keep contended ledger locks typed as busy on windows ([c786587](https://github.com/ScriptedAlchemy/tracedecay/commit/c786587b675b9e9a9f4f0cdc4b211270b5ff7223))
* **hooks:** keep transient spool validation failures typed as io ([0b5c91d](https://github.com/ScriptedAlchemy/tracedecay/commit/0b5c91ddb47710e720f4fd57c8267e012e102cb3))
* **hooks:** refuse non-private existing spool roots ([9cd8732](https://github.com/ScriptedAlchemy/tracedecay/commit/9cd8732a60e4d82a9661aaf37e23b81e8d957bc4))
* **lint:** clear pedantic debt in merged daemon and migrate paths ([6c9a4a2](https://github.com/ScriptedAlchemy/tracedecay/commit/6c9a4a245e5077a493780b3ac88f33787fa21cd5))
* **metadata:** align product release authorities ([92491d8](https://github.com/ScriptedAlchemy/tracedecay/commit/92491d8a89de30e1d3f38fd54486784fb8efe889))
* **privacy:** classify ambiguous LCM JSON as quarantine, not receipt construction ([31648fb](https://github.com/ScriptedAlchemy/tracedecay/commit/31648fbb0b82da37431c3e74fadc3d4fdd41d79c))
* **privacy:** close the remaining Codex P1 gaps after [#522](https://github.com/ScriptedAlchemy/tracedecay/issues/522) merged ([fa9c631](https://github.com/ScriptedAlchemy/tracedecay/commit/fa9c6318b3305039893ffa6a13acc8c2e1adb259))
* **privacy:** derive PartialEq for DetectionError ([fd69979](https://github.com/ScriptedAlchemy/tracedecay/commit/fd6997958af9801d7683d52bb8efb2e8cccc7904))
* **privacy:** derive PartialEq for DetectionError ([71d994f](https://github.com/ScriptedAlchemy/tracedecay/commit/71d994fbfc540774c1c7bb452ac909837edee549))
* **privacy:** derive PartialEq for DetectionError ([3cfb111](https://github.com/ScriptedAlchemy/tracedecay/commit/3cfb111c6d0eb5c4da71854de0e30948ff4e4e97))
* **privacy:** preserve sensitive-field quarantine ([4842360](https://github.com/ScriptedAlchemy/tracedecay/commit/4842360b52f1567e27814a02c7ec0527416491d3))
* **privacy:** prove and sweep superseded payload purges ([69354d2](https://github.com/ScriptedAlchemy/tracedecay/commit/69354d2ef640ecab06fdf980df25cf2b670e672d))
* **privacy:** purge detector-flagged superseded payloads on correction ([592de04](https://github.com/ScriptedAlchemy/tracedecay/commit/592de04a7122506c045d24aced9e5bfcfee70b4f))
* **privacy:** quarantine LCM credential-bearing keys instead of Receipt ([dbf8192](https://github.com/ScriptedAlchemy/tracedecay/commit/dbf8192255d3d39c4133e05bbd443bfd9e13fb81))
* **privacy:** quarantine LCM credential-bearing keys instead of Receipt ([5ce4db9](https://github.com/ScriptedAlchemy/tracedecay/commit/5ce4db9755e2c37f074f121c4ed4ab870cba8b1d))
* **privacy:** quarantine LCM credential-bearing keys instead of Receipt ([fdf163d](https://github.com/ScriptedAlchemy/tracedecay/commit/fdf163d578fbdd8889e3d6af9dedfab60421484c))
* **privacy:** route non-JSON key quarantines to CredentialKeyQuarantine ([0103cff](https://github.com/ScriptedAlchemy/tracedecay/commit/0103cffc906385c8a28153d559cd9a4747be02a0))
* **privacy:** route non-JSON key quarantines to CredentialKeyQuarantine ([ae73d9a](https://github.com/ScriptedAlchemy/tracedecay/commit/ae73d9a5a0265929ec7527b021d0e0745dadc2ef))
* **privacy:** route non-JSON key quarantines to CredentialKeyQuarantine ([2d1137a](https://github.com/ScriptedAlchemy/tracedecay/commit/2d1137ae36b15d6661193df23b637df737e42130))
* **privacy:** split credential-key quarantine Display ([c79d5c5](https://github.com/ScriptedAlchemy/tracedecay/commit/c79d5c515e1e9790eb9f2ccd3b41ec193b023a33))
* **privacy:** split credential-key quarantine Display ([da5cd31](https://github.com/ScriptedAlchemy/tracedecay/commit/da5cd31a599ad62c0a399176075a6cc7b4697bb4))
* **privacy:** split credential-key quarantine Display ([bce2bf5](https://github.com/ScriptedAlchemy/tracedecay/commit/bce2bf5bb665528f11f0bec82aac0a9b5524c142))
* **query:** bound omitted semantic and lexical deadlines ([6e32b35](https://github.com/ScriptedAlchemy/tracedecay/commit/6e32b3516002dd430d849c93deb3f5156d517585))
* **query:** cheaper exact-flat retain + deadline backstop ([8fa116b](https://github.com/ScriptedAlchemy/tracedecay/commit/8fa116bd189d7fc90b2b471f7a4ac052a8035d90))
* **query:** drop Plan 20 framing on budget deadline overrides ([b53812c](https://github.com/ScriptedAlchemy/tracedecay/commit/b53812cbea7d4645e5f3335022e67d4fa62460c2))
* **query:** enforce deadlines across full scans ([ce0b96c](https://github.com/ScriptedAlchemy/tracedecay/commit/ce0b96c72d8a478a00f5e4ef24ccd080090be566))
* **query:** let request budgets override crate deadline fallbacks ([95840eb](https://github.com/ScriptedAlchemy/tracedecay/commit/95840eb072aaa7df3a0258f7fe127ac98b84391e))
* **query:** materialize only retained exact-flat rows ([c1b9e05](https://github.com/ScriptedAlchemy/tracedecay/commit/c1b9e05437e4c0b1ed5e685fb3c643dafae44239))
* **query:** remove unwired lexical budget constructors ([af33753](https://github.com/ScriptedAlchemy/tracedecay/commit/af3375342fbc3280953cbc7e7bb9e28ad78601bd))
* **query:** restore new_admitted_with_budget for daemon mount ([19e3bd7](https://github.com/ScriptedAlchemy/tracedecay/commit/19e3bd7483b56df39c848faa850851b7c74dd816))
* **runtime-core:** interrupt WAL folds on cancellation ([ac8356b](https://github.com/ScriptedAlchemy/tracedecay/commit/ac8356bf86332d634dbebeeea331c4408e66a822))
* **runtime-core:** interrupt WAL folds on cancellation ([93ce096](https://github.com/ScriptedAlchemy/tracedecay/commit/93ce0966a58c2472f3bca177aa787dacf607f8ea))
* **runtime-core:** interrupt WAL folds on cancellation ([262f199](https://github.com/ScriptedAlchemy/tracedecay/commit/262f1998e591eac92b943647db03a2a3c00ffb64))
* **runtime-core:** re-interrupt WAL fold until completion ([c068bc1](https://github.com/ScriptedAlchemy/tracedecay/commit/c068bc1949efd67fd2e8ed2ca78adf0755bf84f1))
* **rusqlite-runtime:** borrow the LazyLock fixture root as &str in placement tests ([4470547](https://github.com/ScriptedAlchemy/tracedecay/commit/44705476e1e80a070bc1ed50f4549970f56d2032))
* **rusqlite-runtime:** drain admitted writes before maintenance ([51f41f7](https://github.com/ScriptedAlchemy/tracedecay/commit/51f41f77584b0f83ec61cb402defa7d350530699))
* **rusqlite-runtime:** drop unused common module from scope set test binary ([ee4bd75](https://github.com/ScriptedAlchemy/tracedecay/commit/ee4bd75b526d95b8a00b9a11481ba5e139340e33))
* **rusqlite-runtime:** expect unused crate-private drain in lib clippy ([f534aa6](https://github.com/ScriptedAlchemy/tracedecay/commit/f534aa6f973a1ab42e4f8880e3518710fa409bbc))
* **rusqlite-runtime:** gate the test-only maintenance drain wrapper ([7480164](https://github.com/ScriptedAlchemy/tracedecay/commit/7480164ebd5dd67892505048b75f20e9dbc597ff))
* **rusqlite-runtime:** keep exclusive drain crate-private ([3305d58](https://github.com/ScriptedAlchemy/tracedecay/commit/3305d5821beabf62d2b8696adce18969c74aca2d))
* **rusqlite-runtime:** keep exclusive drain crate-private ([e69be29](https://github.com/ScriptedAlchemy/tracedecay/commit/e69be294e70b09c8a7b47c94b95fad100c71624e))
* **rusqlite-runtime:** reject blocked inventory before exclusive drain ([9f726be](https://github.com/ScriptedAlchemy/tracedecay/commit/9f726beeae2d6d87f54ed3e52cd0253fb0a32fac))
* **rusqlite-runtime:** reject blocked inventory before exclusive drain ([25f85d6](https://github.com/ScriptedAlchemy/tracedecay/commit/25f85d6a9e8f9862edcc405d37a20fd4f0c2ef76))
* **rusqlite-runtime:** route attempt worktree root through the platform fixture helper ([89a218c](https://github.com/ScriptedAlchemy/tracedecay/commit/89a218c2aa6467bed5b444575040d979cf7b24dd))
* **rusqlite-runtime:** validate maintenance permit before drain ([0862061](https://github.com/ScriptedAlchemy/tracedecay/commit/0862061d74534fdc015912fa03e59e4f718835e4))
* **rusqlite-runtime:** validate maintenance permit before drain ([d0694e7](https://github.com/ScriptedAlchemy/tracedecay/commit/d0694e7dcece02deadd89bb576dca1353a328442))
* **semantic:** keep typed cancel/deadline through pre-install warm ([0b870eb](https://github.com/ScriptedAlchemy/tracedecay/commit/0b870eb7fa204ab6867df2c5fa5a95a31303b499))
* **semantic:** preserve candidate warm interruptions ([fd6ada3](https://github.com/ScriptedAlchemy/tracedecay/commit/fd6ada3c30de3ba62d50050e77648b1cca4438a4))
* **semantic:** warm candidate session before installing serving pointer ([32b5c8f](https://github.com/ScriptedAlchemy/tracedecay/commit/32b5c8fd73b758568587ac8e6b10d5dde227862a))
* **sessions:** block cover-past on observation commit failures ([9430898](https://github.com/ScriptedAlchemy/tracedecay/commit/94308981c94a82a3b6f987df276841dfe026592b))
* **sessions:** block cover-past on observation commit failures ([fcc5a76](https://github.com/ScriptedAlchemy/tracedecay/commit/fcc5a76c789d934f9f614d970dbb11308deb9a8a))
* **sessions:** keep admission uncertainty typed ([3b26f3c](https://github.com/ScriptedAlchemy/tracedecay/commit/3b26f3c0fde1df9150efab6a6e848d7e35d7e19e))
* **snapshot:** take available_space from private-fs ([f3a883b](https://github.com/ScriptedAlchemy/tracedecay/commit/f3a883b0a0414beb25f2b5ea7ab7a72f1a1902d5))
* **storage:** conflict only on populated exact-root duplicates ([ed81625](https://github.com/ScriptedAlchemy/tracedecay/commit/ed81625fbaad5706f5d78b781a25305222537c28))
* **storage:** surface split identity when candidates name the exact root ([510eeb3](https://github.com/ScriptedAlchemy/tracedecay/commit/510eeb33af00b4dd725107dd0ff13306c212cfb1))
* **storage:** type windows sidecar lock contention as contended ([3f10bba](https://github.com/ScriptedAlchemy/tracedecay/commit/3f10bba3d6ffe23f6d1d948fe91beba260ca197a))
* **test:** align windows file-semantics tests with pin contracts ([21ae992](https://github.com/ScriptedAlchemy/tracedecay/commit/21ae99245e4b52980c8a07b6a8c20f2fa005a797))
* **test:** calibrate exact-sql test budgets for hosted-runner disks ([8a45607](https://github.com/ScriptedAlchemy/tracedecay/commit/8a45607c2a9a31a676bb478c7633aa180f1bc281))
* **test:** platform roots for run-control and leak-adjudication suites ([ffcbd76](https://github.com/ScriptedAlchemy/tracedecay/commit/ffcbd7647fb6d025ddd100156e1a565699055a4d))
* **test:** resolve cargo at runtime for archived metadata probes ([d0d2733](https://github.com/ScriptedAlchemy/tracedecay/commit/d0d27335a07cdd35a8182be62978a434e9ea58fe))
* **test:** restore shared fixture root helper for application tests ([bcde960](https://github.com/ScriptedAlchemy/tracedecay/commit/bcde9604d26aa48d639481cd93db366a96fa70ce))
* **test:** restore shared fixture root helper for application tests ([0ef259f](https://github.com/ScriptedAlchemy/tracedecay/commit/0ef259f92c97c317b182765377954dfab73b8949))
* **test:** restore shared fixture root helper for application tests ([5002c5d](https://github.com/ScriptedAlchemy/tracedecay/commit/5002c5dac5c767ada414fa5426d82e676bb9151d))
* **test:** widen exact-sql test budgets for linux runner cleanup ([c36e06f](https://github.com/ScriptedAlchemy/tracedecay/commit/c36e06f66c12cbd2e6773c91ddabf836e882d98c))
* **usecases:** cheaper LCM drain yield and idle frontier init ([db0099b](https://github.com/ScriptedAlchemy/tracedecay/commit/db0099bbd436a81998a90e18891ad33525c0b68c))
* **usecases:** gate repeat deterministic-refusal drain warns ([c805f24](https://github.com/ScriptedAlchemy/tracedecay/commit/c805f24505f0b104fb3277f6112cc9be71e20024))
* **usecases:** inline one-line drain skip increment ([3b56552](https://github.com/ScriptedAlchemy/tracedecay/commit/3b56552a0e03e2e6c7ae428834a9a0d159fcc866))
* **usecases:** keep draining after durable sanitization skip ([7f84b9b](https://github.com/ScriptedAlchemy/tracedecay/commit/7f84b9b5ae8ed8c47ab566fe6d87280040e03108))
* **usecases:** keep durable refusal diagnostics quiet ([482286a](https://github.com/ScriptedAlchemy/tracedecay/commit/482286a723e69a91f3cdc90f150eb9cd6c4e4d6e))
* **usecases:** make the first idle rollup tick immediate ([cfc5450](https://github.com/ScriptedAlchemy/tracedecay/commit/cfc5450fdb3120d32fad1ecce4b833cb182f63c0))
* **usecases:** type drain yield project-call counter ([ae9824b](https://github.com/ScriptedAlchemy/tracedecay/commit/ae9824bfedc960d07e7180c6149fe1b17c245850))


### Performance Improvements

* **code-extraction:** borrow source in hot extract walks ([83086bb](https://github.com/ScriptedAlchemy/tracedecay/commit/83086bb74afb8b22d66d7b2267ec28c083939992))
* **code-extraction:** borrow test callee names ([84951b3](https://github.com/ScriptedAlchemy/tracedecay/commit/84951b3cdbe8d2d119e77e13d5f160a7a92da9c1))
* **code-extraction:** cut no-delimiter signatures at the body child ([95c4e4e](https://github.com/ScriptedAlchemy/tracedecay/commit/95c4e4e764f4b515bbc2a4408674f65f78173856))
* **code-index:** shrink graph publication and adjacency hydration work ([4aca023](https://github.com/ScriptedAlchemy/tracedecay/commit/4aca023289e12f02a3ccbd608896873c986e9545))
* **dashboard-api:** borrow-keyed hit path for LCM display cache ([074eb21](https://github.com/ScriptedAlchemy/tracedecay/commit/074eb21e4cb0cda2a0b068f3cc7358ee09188e79))
* **dashboard-api:** bound LCM display token cache ([23f6bfc](https://github.com/ScriptedAlchemy/tracedecay/commit/23f6bfc5f7a02b9563f184059d94c4bebd8591c5))
* **dashboard-api:** serve LCM display token counts from shared cache ([620f091](https://github.com/ScriptedAlchemy/tracedecay/commit/620f0912446b388b2034a67bff881c1a47bebbf4))
* **graph-db:** skip canonical batch rebuild on stored re-seat ([2d6cd0c](https://github.com/ScriptedAlchemy/tracedecay/commit/2d6cd0cec0b6f27cebc4f2421bdbc6ef6e4c4edd))
* **memory:** scan graph source once per settled reconciliation ([44c8a6b](https://github.com/ScriptedAlchemy/tracedecay/commit/44c8a6ba465555e2611e3e115216fbcc9e37c3ec))
* **runtime-core:** checkpoint WAL snapshot copies in place ([a9c2abd](https://github.com/ScriptedAlchemy/tracedecay/commit/a9c2abd91a47a97e69acc35d4d70f2c6123fe701))
* **runtime-core:** checkpoint WAL snapshot copies in place ([9eb493e](https://github.com/ScriptedAlchemy/tracedecay/commit/9eb493e80e7fa99e10e9db402e2f00ed3d42d1f7))
* **runtime-core:** checkpoint WAL snapshot copies in place ([d2b83e6](https://github.com/ScriptedAlchemy/tracedecay/commit/d2b83e6414f296b76f0325a4c7d7d7eacd2177a1))
* **semantic:** drop eager member byte hashing from lifecycle authority ([fe90ba8](https://github.com/ScriptedAlchemy/tracedecay/commit/fe90ba88bd6f6954023f13e1974fe0b12f4e6844))

## [0.1.0-beta.2](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta.1...v0.1.0-beta.2) (2026-08-19)


### Features

* mount privacy remediation, multi-root dashboard scope, native-integration notifications ([70182de](https://github.com/ScriptedAlchemy/tracedecay/commit/70182de3eae04a3cf81b03d6b2274de8fc0536cb))
* **privacy:** rescan at-rest LCM store bytes under current detector ([1c58d39](https://github.com/ScriptedAlchemy/tracedecay/commit/1c58d39caf5311ff30bb121cdc1e71ec68764632))
* **privacy:** rescan at-rest LCM store bytes under the current detector ([327011a](https://github.com/ScriptedAlchemy/tracedecay/commit/327011a7460f2ec220b50b96ead256e85f87c097))
* **scout:** remount the Context Scout producer path and Plan 20 flag ([ab6099e](https://github.com/ScriptedAlchemy/tracedecay/commit/ab6099e45651a249d7699cb2300cd8764a0cea66))


### Bug Fixes

* **daemon:** harden project privacy and status routing ([f1655c8](https://github.com/ScriptedAlchemy/tracedecay/commit/f1655c8ae3efc44c229f7ee7eab760a1aec57558))
* **daemon:** join reconciliation workers before closing retained graphs ([59b3760](https://github.com/ScriptedAlchemy/tracedecay/commit/59b37600047d2abc5909275986c1f00eb85055c6))
* **graph-db:** scale batch bound and keep budget identity ([2af6170](https://github.com/ScriptedAlchemy/tracedecay/commit/2af6170194a417e3f7d4819cce5fa5e31fb40004))
* **privacy:** scan labels and drain retained statuses ([a19bc5a](https://github.com/ScriptedAlchemy/tracedecay/commit/a19bc5a11597bf22a1c3b6aea39d9f7f9a73e651))
* **scout:** keep hook cycles live and retryable ([d9e69f7](https://github.com/ScriptedAlchemy/tracedecay/commit/d9e69f72b8ea6d6f6446f2972a3bd57b39407941))
* **sessions:** carry admission retry verdict through jsonl ingest wrap ([42cb37d](https://github.com/ScriptedAlchemy/tracedecay/commit/42cb37dd19b04b89fbab3b503ce6f8ccee92fc85))

## [0.1.0-beta.1](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.1.0-beta...v0.1.0-beta.1) (2026-08-19)


### Bug Fixes

* **graph-db:** canonicalize operation paths before identity checks ([001a243](https://github.com/ScriptedAlchemy/tracedecay/commit/001a243a35ab8355b03af8f2b20bfc8559de2c21))

## [0.1.0-beta](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.74...v0.1.0-beta) (2026-08-19)


### Features

* **observability:** mount adoption census and outcome funnel ([5faa6fe](https://github.com/ScriptedAlchemy/tracedecay/commit/5faa6fe270e2ced270fbc50e275fc22a57c7c0fd))
* **observability:** mount github stack capability and drift receipts ([04b1dad](https://github.com/ScriptedAlchemy/tracedecay/commit/04b1dad4f912b6bec603731796c31ed592e300c0))
* **observability:** mount index lifecycle and retrieval-pipeline lanes ([f176b81](https://github.com/ScriptedAlchemy/tracedecay/commit/f176b819f0d3b7416f79b56c0b196b5dff639186))
* **observability:** mount no-progress terminals for wall-exhausted work ([f6d5c55](https://github.com/ScriptedAlchemy/tracedecay/commit/f6d5c55dda76fb93dd964c426395888572bb319b))
* **observability:** mount unmounted emitters and generation-bound joins ([ac471d7](https://github.com/ScriptedAlchemy/tracedecay/commit/ac471d7eb4014e2d7ffdb121805f200bd21f914f))
* **observability:** mount work-conflict prediction and outcome receipts ([fc7e248](https://github.com/ScriptedAlchemy/tracedecay/commit/fc7e248fd19236fbb9ab502ca2666bf33a209167))
* **workflow:** mount the remaining Work/workflow product surface ([3cfccec](https://github.com/ScriptedAlchemy/tracedecay/commit/3cfccec036a6e359918120133fccd8fad0673eb2))


### Bug Fixes

* **cli:** compose the caller's own spool evidence for remote query ([d1973f4](https://github.com/ScriptedAlchemy/tracedecay/commit/d1973f4c2852a2fb6636507959461491ae921561))
* **daemon-client:** type post-cancel transport failures as indeterminate ([f0dacc1](https://github.com/ScriptedAlchemy/tracedecay/commit/f0dacc1816055c024b66cb8f83e75398e2d9df1c))
* **daemon:** report an uncomposable catalog as unavailable on activate ([997d897](https://github.com/ScriptedAlchemy/tracedecay/commit/997d897342643aad0e780f68638f89e26c07304c))
* **dashboard-api:** serve selected-project workflow reads ([e4c8b51](https://github.com/ScriptedAlchemy/tracedecay/commit/e4c8b516909719e7a68c6c7732ba03806f1e215d))
* **dashboard:** refuse workflow lifecycle writes in read-only scope ([e27d3c6](https://github.com/ScriptedAlchemy/tracedecay/commit/e27d3c6701790a80d3d8930c6014e042bf34e308))
* **dashboard:** require a readable cell before an integration headline ([ed852d4](https://github.com/ScriptedAlchemy/tracedecay/commit/ed852d4c5acc5c49a1748ff1d23d494fff9c242f))
* **dashboard:** reset workflow lifecycle controls per definition ([fe230de](https://github.com/ScriptedAlchemy/tracedecay/commit/fe230dea09571b919662d409fe11b5cf3ad94d3e))
* **db:** restore the consolidation authority restriction lost in merge ([812fff4](https://github.com/ScriptedAlchemy/tracedecay/commit/812fff47fd44fbebf654b124792fdfcf2742a072))
* **graph-db:** size generation capacity for real repository scale ([273b1ef](https://github.com/ScriptedAlchemy/tracedecay/commit/273b1ef33861ef777c909f34dc0568eaab62840f))
* **hooks:** keep contended ledger locks typed as busy on windows ([2ef0488](https://github.com/ScriptedAlchemy/tracedecay/commit/2ef0488044c096ef0e270d3b36abd8437e91b6a8))
* **hooks:** keep transient spool validation failures typed as io ([02ccf17](https://github.com/ScriptedAlchemy/tracedecay/commit/02ccf178c95e279299593be20c9e8c986e0ea7f2))
* **hooks:** refuse non-private existing spool roots ([aaed3b2](https://github.com/ScriptedAlchemy/tracedecay/commit/aaed3b2e87f593e9d738155368b2e01ee0c67b77))
* **lint:** clear pedantic debt in merged daemon and migrate paths ([e814221](https://github.com/ScriptedAlchemy/tracedecay/commit/e814221e1e185489e8da873356424531629e5f29))
* **release:** align server.json with release 0.0.74 ([ad257ba](https://github.com/ScriptedAlchemy/tracedecay/commit/ad257babf7694688ad252595d2b13ddd1d773cec))
* **sdk:** never proxy loopback remote daemon requests ([bd1e080](https://github.com/ScriptedAlchemy/tracedecay/commit/bd1e0801d7e06b9185a30d3205bd5841f79ca9a5))
* **sdk:** never route the loopback remote target through a proxy ([3c0f269](https://github.com/ScriptedAlchemy/tracedecay/commit/3c0f269d4dc9f0f67e1a54024bf53f7dfbfed62f))
* **storage:** conflict only on populated exact-root duplicates ([b3f5c11](https://github.com/ScriptedAlchemy/tracedecay/commit/b3f5c11ef65a700e543f36d18ddf61035d79d92d))
* **storage:** surface split identity when candidates name the exact root ([f7040ae](https://github.com/ScriptedAlchemy/tracedecay/commit/f7040aecc4b4f19aae93167ce95a6d9a72892e15))
* **storage:** type windows sidecar lock contention as contended ([159caae](https://github.com/ScriptedAlchemy/tracedecay/commit/159caaee501757261ca2b39e271a1b1302a70a4c))
* **test:** align windows file-semantics tests with pin contracts ([2bf81d9](https://github.com/ScriptedAlchemy/tracedecay/commit/2bf81d9ca886d9fc5a8d66f42c7af68367a157f3))
* **test:** calibrate exact-sql test budgets for hosted-runner disks ([34ccacc](https://github.com/ScriptedAlchemy/tracedecay/commit/34ccacce07bd26cf40f498369db6f85be9fdd77a))
* **test:** platform roots for run-control and leak-adjudication suites ([12352b5](https://github.com/ScriptedAlchemy/tracedecay/commit/12352b59d0e5a00722c040fd1346b0f5ce22519f))
* **test:** widen exact-sql test budgets for linux runner cleanup ([a91754d](https://github.com/ScriptedAlchemy/tracedecay/commit/a91754d3621e2fa1aaa0c1720c843682e8db5285))
* **windows:** gate unix-only tests and expose portable inventory seams ([9b8599f](https://github.com/ScriptedAlchemy/tracedecay/commit/9b8599f73282536885af6bfee57f461c09b005b5))

## [0.0.74](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.73...v0.0.74) (2026-08-19)


### Bug Fixes

* **daemon:** abort watchers before joins ([fa93535](https://github.com/ScriptedAlchemy/tracedecay/commit/fa935352e75c9cdb9b22ea3f513ac247c002eaae))
* **daemon:** bound maintenance shutdown ([caba6eb](https://github.com/ScriptedAlchemy/tracedecay/commit/caba6eba7ae2a41bcd9c8827230a39db101331b0))
* **db:** restrict consolidation authority ([a556506](https://github.com/ScriptedAlchemy/tracedecay/commit/a556506d2eaf460fc62fb6f74603c17dc043e5fc))
* **migrate:** authorize staged databases ([850414b](https://github.com/ScriptedAlchemy/tracedecay/commit/850414bb1a91a3ee3ea89470a14de455332a9054))
* **storage:** fail closed on unreadable inventory ([6e92ed4](https://github.com/ScriptedAlchemy/tracedecay/commit/6e92ed4f3d5501700a666b3b103119413b70d6d1))
* **storage:** harden project store authority and resolution ([3050018](https://github.com/ScriptedAlchemy/tracedecay/commit/30500186caa9375d3daa145aee0f88803e51792f))
* **storage:** harden recovery validation ([71b19fc](https://github.com/ScriptedAlchemy/tracedecay/commit/71b19fc1f9ed03e8a5be7507d7d241b3dffd18aa))
* **storage:** honor aliases with repository markers ([91944bc](https://github.com/ScriptedAlchemy/tracedecay/commit/91944bc6ce0828e9556411de45be135249a2a677))
* **storage:** isolate branch recovery markers ([82876ea](https://github.com/ScriptedAlchemy/tracedecay/commit/82876ea591988eb0e3d242f1e3d727a18991d81d))
* **storage:** preserve exact-root precedence ([df96e9b](https://github.com/ScriptedAlchemy/tracedecay/commit/df96e9b5c2ba3aba162ab47c91777567d17ae181))
* **storage:** reject empty recovery stores ([043a047](https://github.com/ScriptedAlchemy/tracedecay/commit/043a047e03b87cdeb0bf77241a852ec2bf0f80d7))
* **storage:** trust exact worktree registry aliases ([a79f70c](https://github.com/ScriptedAlchemy/tracedecay/commit/a79f70cc3bb4b307ff17444a3adafaae8b52f670))
* **storage:** validate auxiliary health first ([a818fcd](https://github.com/ScriptedAlchemy/tracedecay/commit/a818fcdcbc8f90e00fbf95437f43dd05e41001e3))


### Performance Improvements

* **mcp:** reuse active selected project ([726ce54](https://github.com/ScriptedAlchemy/tracedecay/commit/726ce54d4a2578efa8bf4774e898f4364d25bcdf))
* **session:** bound correlation presence checks ([25b67d1](https://github.com/ScriptedAlchemy/tracedecay/commit/25b67d1f526f116398701d47753e877e85cd4c56))
* **storage:** avoid duplicate recovery scans ([2467ff9](https://github.com/ScriptedAlchemy/tracedecay/commit/2467ff9dc5609916a28304384f0b1341639e3050))
* **storage:** avoid full counts on exact roots ([ab7be60](https://github.com/ScriptedAlchemy/tracedecay/commit/ab7be60b9164afe6b2100b51bdaabe94c1380b09))
* **storage:** bound conflict inventory ([a299410](https://github.com/ScriptedAlchemy/tracedecay/commit/a2994101fb83565eae98151308fabb68682ce2e3))
* **storage:** check the serving branch graph ([ac0b0c9](https://github.com/ScriptedAlchemy/tracedecay/commit/ac0b0c91b45117069629b29adf1fb5300dfbef4f))
* **storage:** trust healthy exact root among duplicates ([133ca5c](https://github.com/ScriptedAlchemy/tracedecay/commit/133ca5c48bac9ecfb054f9ea59e6435feeca0e94))

## [0.0.73](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.72...v0.0.73) (2026-08-04)


### Bug Fixes

* **cli:** retrieve truncated daemon JSON ([#503](https://github.com/ScriptedAlchemy/tracedecay/issues/503)) ([bfc2825](https://github.com/ScriptedAlchemy/tracedecay/commit/bfc2825c87dd4903538f2d2bede1f86bb4e1590f))

## [0.0.72](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.71...v0.0.72) (2026-08-04)


### Bug Fixes

* **update:** quiesce daemon before lifecycle lock ([#501](https://github.com/ScriptedAlchemy/tracedecay/issues/501)) ([cfa22ae](https://github.com/ScriptedAlchemy/tracedecay/commit/cfa22aeb7b1fb7bbb5bdb3625f8d31df1f87ab23))

## [0.0.71](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.70...v0.0.71) (2026-08-04)


### Bug Fixes

* **update:** reuse lifecycle lease for Hermes refresh ([#499](https://github.com/ScriptedAlchemy/tracedecay/issues/499)) ([19ff99a](https://github.com/ScriptedAlchemy/tracedecay/commit/19ff99a53ab20173027041967bb477b05a819a7e))

## [0.0.70](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.69...v0.0.70) (2026-08-04)


### Bug Fixes

* **release:** tolerate missing release PR output ([b39adb8](https://github.com/ScriptedAlchemy/tracedecay/commit/b39adb812e7efaed33db9ff4f2cd22c5ecf849b0))

## [0.0.69](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.68...v0.0.69) (2026-08-04)


### Bug Fixes

* address unresolved review and release issues ([#492](https://github.com/ScriptedAlchemy/tracedecay/issues/492)) ([f4510b4](https://github.com/ScriptedAlchemy/tracedecay/commit/f4510b453ff9b8d6a789e6ef8edfb0d6fbc3670d))
* **daemon:** close startup readiness races ([#494](https://github.com/ScriptedAlchemy/tracedecay/issues/494)) ([b9b8c25](https://github.com/ScriptedAlchemy/tracedecay/commit/b9b8c252284652d7a1844bbcc29b48c4e1e080c1))
* **release:** keep root lockfile version aligned ([8a2018e](https://github.com/ScriptedAlchemy/tracedecay/commit/8a2018e8743de8a2852a169ca8a11db7020d9792))
* **release:** switch stable distribution to GitHub assets ([6217363](https://github.com/ScriptedAlchemy/tracedecay/commit/6217363f0bacf0b033f5ab456f645615f6e54484))
* **release:** update root lockfile deterministically ([#493](https://github.com/ScriptedAlchemy/tracedecay/issues/493)) ([3ee78a8](https://github.com/ScriptedAlchemy/tracedecay/commit/3ee78a8c9c39874548c1bb9220a3c45958e71641))
* **release:** use package-neutral GitHub tags ([#495](https://github.com/ScriptedAlchemy/tracedecay/issues/495)) ([bf78342](https://github.com/ScriptedAlchemy/tracedecay/commit/bf7834235968f952d0eb4dc897494eaec19fbe08))

## [Unreleased]

### Added

- *(dashboard)* rebuild the Code workspace's default lens as the lookbook V2
  semantic cortex: a seven-cell graph register, a full-bleed field with HUD
  legends, an exact ledger, and a workspace-owned inspector that reads the
  pinned symbol against the graph, neighbours, strata, index-freshness and
  diagnostics authorities, each in its own typed state. Hover inspects
  without a read; click pins the URL identity. The shell status strip now
  carries workspace-published registers (Code posts Graph / Index /
  Selection). Published `view=topology` links resolve to `cortex`.

### Fixed

- *(doctor)* independent `tracedecay doctor` checks run concurrently, and
  health reads use the reserved reader lane without waiting on DB locks.

- *(admission)* `NotApplicable` is a terminal no-op in the shared replay-pass
  decision. A closed status that leaves the spool unchanged now stops until
  the next kick instead of entering the retryable backoff arm.

- *(daemon)* an aborted `wait_for_production_composition_code_index` now shuts
  down the composition server it already mounted, matching the successful
  path; the partial mount no longer leaks its background owners.

- *(code-index)* the background worker consults the typed publication-authority
  park instead of a loop-local bool, so a park it has not yet observed still
  stops reconcile. Branch publication handles `NotApplicable` as a closed
  refusal, and projection receipts no longer invent a per-chunk reused list
  the parent-delta contract removed.

- *(store)* classify Windows `ERROR_LOCK_VIOLATION` (33) as typed lock
  contention at the graph-replay pool and quarantine decision locks. One
  non-blocking acquire still runs before an expired held-lock deadline
  becomes `GraphReplayPoolBusy`, so directory/symlink UnsafeState can win
  and busy deferrals stay typed instead of Storage/Unavailable
  ([#918](https://github.com/ScriptedAlchemy/tracedecay/issues/918)).

### Performance Improvements

- *(rusqlite)* install the writer ledger schema once at connection open and
  reuse cached ledger statements, so request-path lookups no longer parse
  `CREATE TABLE`.

### Removed

- *(cli)* for the explicit 0.1.0 breaking release, remove the shipped
  `claude-install`, `update-plugins`, and `claude-uninstall` host lifecycle
  aliases. Use `install`, `update-plugin`, and `uninstall`; the old spellings
  now fail as invalid subcommands.
- *(storage)* retire the `tracedecay-migrate` crate and the v0.0.67
  released-shape migration exception. Operators on a v0.0.67-era store shape
  now get a typed `ResetRequired` instead of an in-place upgrade path; this
  is a deliberate removal (fresh-store/final-schema doctrine), not a
  regression.

## [0.0.68](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.67...v0.0.68) - 2026-08-03

### Fixed

- *(cargo)* isolate nested worktrees without dropping packaged dashboard assets
- *(grep)* scope generated path glob traversal
- *(grep)* honor generated directory path globs
- *(grep)* bound filesystem scans
- *(sessions)* preserve and retry uncertain worktree membership
- *(sessions)* defer uncertain session routing
- *(storage)* bound legacy worktree probing
- *(worktrees)* avoid blocking Git discovery

### Performance

- *(sessions)* cache worktree metadata resolution

## [0.0.67](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.66...v0.0.67) - 2026-07-27

### Fixed

- *(daemon)* bound project open only when a writer is busy
- *(storage)* keep store inventory off the resolve path
- *(storage)* sync preserved recovery set on Windows
- auto-repair corrupt branch stores
- restore daemon catalog build
- *(daemon)* raise managed service file limit
- address follow-up storage and daemon findings
- address daemon and storage review findings
- *(daemon)* cover full shutdown window
- *(daemon)* wait for lifecycle lease release
- *(daemon)* unblock managed service restart
- *(daemon)* coordinate scheduler discovery
- *(daemon)* unblock uncached worktree tools
- *(daemon)* drain portable warmups safely
- *(mcp)* preserve portable bootstrap parity
- *(mcp)* unblock fresh daemon startup
- *(daemon)* keep cached MCP servers responsive
- *(storage)* prefer healthy exact worktree shard
- *(storage)* prefer exact worktree manifest root
- *(doctor)* use compact daemon health snapshot
- *(tests)* harden Windows daemon fixtures
- *(storage)* harden cross-platform daemon authority
- *(daemon)* release legacy sync ownership after writes
- *(daemon)* reuse global database authority
- *(storage)* stabilize daemon-owned database access
- *(tests)* isolate database ownership fixtures
- *(storage)* clear integrity clippy blockers
- *(storage)* repair integrity follow-up build
- *(storage)* close sole-daemon integrity gaps
- *(storage)* finish sole-daemon ownership integration
- *(storage)* enforce sole-daemon database ownership

### Other

- Merge remote-tracking branch 'origin/master' into pr-478-fmt
- *(daemon)* name the MCP bootstrap outcome enum
- apply rustfmt to daemon and storage changes
- *(storage)* normalize Windows authority paths
- *(daemon)* share initialize registry authority

## [0.0.66](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.65...v0.0.66) - 2026-07-13

### Fixed

- *(storage)* preflight dirty graph recovery read-only

## [0.0.65](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.64...v0.0.65) - 2026-07-13

### Fixed

- *(migrate)* report invalid reconstruction metadata
- *(ci)* satisfy clippy let-else lint
- *(migrate)* align branch metadata validation

### Other

- Merge branch 'master' into fix/consolidate-legacy-single-db

## [0.0.64](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.63...v0.0.64) - 2026-07-12

### Fixed

- *(storage)* close snapshots before scratch cleanup
- *(storage)* normalize Windows consolidation state
- *(hermes)* trust backend replay shrink estimates
- *(hermes)* preserve atomic LCM tool transactions
- *(storage)* preserve dirty markers in backups
- *(memory)* preserve project store on branch databases
- *(memory)* reuse daemon database handle
- *(storage)* exclude runtime locks from backups
- *(storage)* report locked migration copy path
- *(storage)* avoid Windows snapshot copy locks

## [0.0.63](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.62...v0.0.63) - 2026-07-12

### Fixed

- *(upgrade)* show safe shutdown progress

## [0.0.62](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.61...v0.0.62) - 2026-07-12

### Fixed

- *(automation)* protect managed skill ownership

## [0.0.61](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.60...v0.0.61) - 2026-07-12

### Fixed

- *(automation)* isolate managed skill test exports

## [0.0.60](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.59...v0.0.60) - 2026-07-12

### Fixed

- *(hooks)* preserve compact agent discovery
- *(daemon)* bound runtime teardown
- *(daemon)* bound background task shutdown
- *(hooks)* keep Codex steering within compact budget
- *(agents)* document JSON tool fallback arguments
- *(hermes)* preserve replay identity during compression
- *(memory)* defer vacuum until exclusive maintenance

## [0.0.59](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.58...v0.0.59) - 2026-07-12

### Added

- *(dev)* add stable dogfood install workflow

### Fixed

- *(dev)* launch dogfood without nested cargo
- *(hermes)* correlate turns across project scopes
- *(hermes)* resolve session projects through registry
- *(hermes)* route projectless compression to user store
- harden runtime routing and ci

### Other

- restore structured backfill process state
- canonicalize registry alias fixtures

## [0.0.58](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.57...v0.0.58) - 2026-07-11

### Fixed

- *(windows)* skip unsupported migration runtime
- *(windows)* harden migration recovery tests
- *(windows)* exercise migration recovery
- *(windows)* secure lifecycle handoff

### Other

- *(windows)* exercise consolidation suite
- *(windows)* isolate offline migration locks
- *(windows)* skip unsupported consolidation suite

## [0.0.57](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.56...v0.0.57) - 2026-07-11

### Fixed

- *(windows)* handle platform-specific runtime behavior
- *(daemon)* gate unix shutdown internals
- *(sessions)* harden user routing and daemon shutdown

### Other

- Merge remote-tracking branch 'origin/master' into fix/user-message-search-storage-scope

## [0.0.56](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.55...v0.0.56) - 2026-07-11

### Fixed

- *(hermes)* isolate projectless host routing ([#445](https://github.com/ScriptedAlchemy/tracedecay/pull/445))

## [0.0.55](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.54...v0.0.55) - 2026-07-11

### Fixed

- *(agents)* recover post-update integration state

## [0.0.54](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.53...v0.0.54) - 2026-07-11

### Added

- *(memory)* add autonomous user-scoped learning
- *(memory)* add transactional graph grooming
- *(automation)* review Hermes terminal receipts
- *(automation)* apply safe skill consolidations
- *(hermes)* export managed skills through plugin discovery
- *(automation)* wake reviews from fresh session activity
- *(memory)* add profile-level user scope

### Fixed

- *(storage)* preserve fact relations in consolidation
- *(memory)* bound and validate graph grooming
- *(storage)* preserve branch snapshot recovery files
- *(hermes)* gate receipt reviews on ingested turns
- *(storage)* snapshot live branch databases safely
- *(sessions)* backfill Hermes turns by project evidence
- *(hermes)* correlate live turns with projects
- *(mcp)* avoid panic in memory status schema
- *(hermes)* configure all profile providers
- *(hermes)* isolate memory routes and context clones
- *(hermes)* route memory by session workspace
- *(hermes)* guard plugin nudge and memory retrieval

### Other

- *(automation)* restore guarded skill consolidation
- *(automation)* keep skill consolidations staged

## [0.0.53](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.52...v0.0.53) - 2026-07-10

### Fixed

- *(doctor)* isolate registry diff conflicts ([#440](https://github.com/ScriptedAlchemy/tracedecay/pull/440))
- *(doctor)* derive orphan stores from registry reconstruction ([#439](https://github.com/ScriptedAlchemy/tracedecay/pull/439))
- *(storage)* retire applied consolidation inputs ([#438](https://github.com/ScriptedAlchemy/tracedecay/pull/438))
- *(db)* keep FTS repair out of search reads ([#435](https://github.com/ScriptedAlchemy/tracedecay/pull/435))
- *(sqlite)* disable graph mmap across peer checkpoints ([#436](https://github.com/ScriptedAlchemy/tracedecay/pull/436))

## [0.0.52](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.51...v0.0.52) - 2026-07-10

### Fixed

- *(storage)* make registry reconstruction conflict-safe ([#434](https://github.com/ScriptedAlchemy/tracedecay/pull/434))
- *(hooks)* honor lifecycle quiescence

## [0.0.51](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.50...v0.0.51) - 2026-07-10

### Other

- *(storage)* index consolidation message lookups

## [0.0.50](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.49...v0.0.50) - 2026-07-10

### Fixed

- *(storage)* preserve divergent session variants

## [0.0.49](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.48...v0.0.49) - 2026-07-10

### Fixed

- *(storage)* recover untracked branch graphs

## [0.0.48](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.47...v0.0.48) - 2026-07-10

### Added

- *(mcp)* refresh tools after daemon generation change ([#422](https://github.com/ScriptedAlchemy/tracedecay/pull/422))

### Fixed

- *(storage)* add explicit split-store consolidation ([#425](https://github.com/ScriptedAlchemy/tracedecay/pull/425))
- *(analytics)* aggregate sections before sampling ([#424](https://github.com/ScriptedAlchemy/tracedecay/pull/424))
- *(memory)* preserve FTS5 relevance direction ([#423](https://github.com/ScriptedAlchemy/tracedecay/pull/423))
- *(hermes)* use the user TraceDecay profile ([#407](https://github.com/ScriptedAlchemy/tracedecay/pull/407))
- *(runtime)* proxy MCP before opening local stores ([#420](https://github.com/ScriptedAlchemy/tracedecay/pull/420))
- *(edit)* make move_symbol writes race-safe ([#419](https://github.com/ScriptedAlchemy/tracedecay/pull/419))
- *(doctor)* surface identity split conflicts ([#417](https://github.com/ScriptedAlchemy/tracedecay/pull/417))

### Other

- Merge pull request #414 from ScriptedAlchemy/codex/move-symbol
- Merge pull request #411 from ScriptedAlchemy/codex/doctor-foreign-skills

## [0.0.47](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.46...v0.0.47) - 2026-07-10

### Fixed

- *(sessions)* collapse copied subagent prompts ([#410](https://github.com/ScriptedAlchemy/tracedecay/pull/410))

## [0.0.46](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.45...v0.0.46) - 2026-07-10

### Fixed

- *(runtime)* drain daemon safely during upgrades
- *(storage)* preserve detached worktree isolation
- *(storage)* recognize linked-worktree legacy stores
- *(storage)* adopt legacy identity stores safely
- *(codex)* validate preserved marketplace identity
- *(hooks)* classify trusted compiler failure evidence
- harden hook trust and hint integrity
- *(cursor)* brand plugin MCP as tracedecay (not graph) ([#400](https://github.com/ScriptedAlchemy/tracedecay/pull/400))

### Other

- Merge pull request #405 from ScriptedAlchemy/codex/legacy-store-adoption

## [0.0.45](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.44...v0.0.45) - 2026-07-09

### Added

- add investigating-unexpected-changes skill + hint

### Fixed

- *(mcp)* anchor PR context at merge base
- *(skills)* reconcile bundled skill registries
- narrow force-push hint triggers to possessive confusion forms

### Other

- *(runtime)* keep process identity API minimal ([#398](https://github.com/ScriptedAlchemy/tracedecay/pull/398))
- *(mcp)* tree-sitter masked source for text scanners ([#391](https://github.com/ScriptedAlchemy/tracedecay/pull/391))
- Merge pull request #395 from ScriptedAlchemy/codex/post-wave-cleanup
- *(dashboard)* isolate fixtures from session catch-up ([#394](https://github.com/ScriptedAlchemy/tracedecay/pull/394))
- *(git-watch)* observe exact debounce drains ([#393](https://github.com/ScriptedAlchemy/tracedecay/pull/393))
- *(skills)* validate branch context against live Git

## [0.0.44](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.43...v0.0.44) - 2026-07-09

### Added

- *(plugins)* add MCP-optional capability discovery ([#368](https://github.com/ScriptedAlchemy/tracedecay/pull/368))
- daemon auto-tracking of open PR branches

### Fixed

- *(sessions)* deduplicate Claude reasoning text ([#384](https://github.com/ScriptedAlchemy/tracedecay/pull/384))
- *(mcp)* cover all standard format captures ([#383](https://github.com/ScriptedAlchemy/tracedecay/pull/383))
- *(skills)* harden managed-skill materialization
- *(pr-autotrack)* harden daemon PR-branch auto-tracking ([#377](https://github.com/ScriptedAlchemy/tracedecay/pull/377))
- *(backfill)* make structured-row sweep process-safe
- *(sessions)* distinguish produced and observed commits ([#369](https://github.com/ScriptedAlchemy/tracedecay/pull/369))
- *(daemon)* reconcile owned PR tracking safely ([#367](https://github.com/ScriptedAlchemy/tracedecay/pull/367))
- *(skills)* preserve materialization ownership safely ([#366](https://github.com/ScriptedAlchemy/tracedecay/pull/366))

### Other

- hash reconcile artifacts once, reuse shared sha256 helper
- Merge pull request #376 from ScriptedAlchemy/codex/attribution-hardening
- Merge pull request #375 from ScriptedAlchemy/codex/lcm-grep-cap-disclosure
- Merge pull request #374 from ScriptedAlchemy/codex/backfill-process-safety

## [0.0.43](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.42...v0.0.43) - 2026-07-09

### Fixed

- restore test attribute placement in message_noise
- bare code fences no longer count as work evidence
- precompute inventory key and guard branch-inventory over-match
- *(sessions)* hoist listing indicators above statements for clippy
- *(sessions)* widen fetch instead of panicking on large limits
- *(sessions)* downrank inventory noise in message_search ranking

### Other

- deslop message noise followups

## [0.0.42](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.41...v0.0.42) - 2026-07-09

### Fixed

- *(storage)* preserve symlink guard under macOS temp roots
- *(storage)* scope symlink guard to the final path component
- *(graph)* reject external qualified calls, prune lcm table
- *(graph)* resolver prefilter, scheduler hardening, security batch

## [0.0.41](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.40...v0.0.41) - 2026-07-09

### Added

- *(sessions)* ingest and surface Codex thread goals

### Fixed

- *(db)* stop conflating attrs_start_line 0 with unset

### Other

- Merge pull request #347 from ScriptedAlchemy/codex/fix-unsafe-patterns
- Merge pull request #340 from ScriptedAlchemy/codex/session-recovery-fixes
- Merge pull request #346 from ScriptedAlchemy/codex/goal-ingestion

## [0.0.40](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.39...v0.0.40) - 2026-07-09

### Added

- compact tool telemetry ingestion across Codex, Claude Code, and Cursor ([#325](https://github.com/ScriptedAlchemy/tracedecay/pull/325))

### Fixed

- *(config)* atomic user-config saves with honest errors and recovery
- eliminate three CI test flakes at their roots

### Other

- Merge pull request #322 from ScriptedAlchemy/codex/project-discovery-rendering
- Merge remote-tracking branch 'origin/master' into codex/project-discovery-rendering-fixes
- Merge pull request #338 from ScriptedAlchemy/codex/automation-resilience

## [0.0.39](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.38...v0.0.39) - 2026-07-08

### Fixed

- lock private jsonl appends ([#323](https://github.com/ScriptedAlchemy/tracedecay/pull/323))

## [0.0.38](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.37...v0.0.38) - 2026-07-08

### Fixed

- *(hooks)* broaden hint eval coverage
- *(hooks)* compact TraceDecay hook steering

### Other

- Merge pull request #318 from ScriptedAlchemy/release-plz-2026-07-08T00-48-50Z
- *(hooks)* make hint eval coverage explicit
- *(hooks)* table-drive hint eval cleanup
- *(hooks)* centralize hint category metadata
- simplify hook eval helpers
- *(hooks)* deslop hint classifier changes
- *(hooks)* share shell command parsing
- *(hooks)* deslop hint eval coverage
- *(hooks)* expand hint scenario evals

## [0.0.37](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.36...v0.0.37) - 2026-07-08

### Fixed

- simplify autonomous memory curation

### Other

- remove dead legacy automation config knobs

## [0.0.36](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.35...v0.0.36) - 2026-07-07

### Fixed

- *(cursor)* ignore stale degraded MCP ambiguity logs

## [0.0.35](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.34...v0.0.35) - 2026-07-07

### Fixed

- *(upgrade)* clarify missing release asset state

## [0.0.34](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.33...v0.0.34) - 2026-07-07

### Added

- install codex managed agents
- *(codex)* install proactive memory prompt rules
- *(memory)* document proactive fact-store guidance
- *(mcp)* improve tool output rendering
- *(memory)* reinforce recalled fact ranking
- add memory feedback trust scenario
- capture default timing telemetry
- make the worldwide token-savings counter opt-in

### Fixed

- *(release)* guard against unpublished version drift
- provider-neutral ingest guidance
- *(mcp)* normalize read symbol context lines
- *(claude)* validate marketplace metadata
- refresh Codex managed agent overlays
- address automation cleanup review findings
- satisfy renderer clippy lint
- restore skill renderer module
- stabilize automation cleanup CI
- *(diagnostics)* improve freshness handling
- satisfy clippy large-future lints
- route init to worktree-local index

### Other

- clarify repo-local cargo targets
- simplify README
- Fix Codex hook manifest schema
- release v0.0.34
- simplify diagnostics and renderer fixes
- split MCP render and diagnostics boundaries
- Merge remote-tracking branch 'origin/codex/lazy-ignored-dependency-indexing' into simplify/automation-mcp-cleanup
- split mcp renderer tests
- *(evals)* document the fact-store triggering/adoption scorecard
- behavior-preserving cleanups from the merged #295 changes

## [0.0.33](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.32...v0.0.33) - 2026-07-06

### Fixed

- *(codex)* silence plugin-only MCP cleanup ([#294](https://github.com/ScriptedAlchemy/tracedecay/pull/294))

### Other

- Fix automation self-improvement review findings

## [0.0.32](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.31...v0.0.32) - 2026-07-05

### Added

- add repo-local TraceDecay usage skills ([#292](https://github.com/ScriptedAlchemy/tracedecay/pull/292))

## [0.0.31](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.30...v0.0.31) - 2026-07-05

### Other

- *(mcp)* split session tool definitions ([#290](https://github.com/ScriptedAlchemy/tracedecay/pull/290))

## [0.0.30](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.29...v0.0.30) - 2026-07-05

### Added

- *(sessions)* index workflow runs and agents (layer 2 of session intelligence) ([#284](https://github.com/ScriptedAlchemy/tracedecay/pull/284))
- *(plugin)* add plugin-suite improvements
- *(sessions)* add git-anchored session correlation
- *(claude)* add plugin namespace permissions
- *(sessions)* add date filters to recall search ([#275](https://github.com/ScriptedAlchemy/tracedecay/pull/275))

### Fixed

- migrate Codex plugin cache to personal namespace ([#282](https://github.com/ScriptedAlchemy/tracedecay/pull/282))

### Other

- Support stdin for tool args ([#286](https://github.com/ScriptedAlchemy/tracedecay/pull/286))
- *(git-watch)* make auto-sync watcher tests deterministic ([#285](https://github.com/ScriptedAlchemy/tracedecay/pull/285))
- isolate install-family tests from process-global env bleed ([#283](https://github.com/ScriptedAlchemy/tracedecay/pull/283))
- split oversized merged modules ([#287](https://github.com/ScriptedAlchemy/tracedecay/pull/287))
- configure Cargo scratch build paths

## [0.0.29](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.28...v0.0.29) - 2026-07-04

### Added

- *(claude)* sync Claude Code plugin cache on install and update ([#273](https://github.com/ScriptedAlchemy/tracedecay/pull/273))

### Fixed

- *(sessions)* follow store remote fallback for renamed checkouts ([#269](https://github.com/ScriptedAlchemy/tracedecay/pull/269))
- *(lsp)* classify initialize-request write failures with stderr ([#270](https://github.com/ScriptedAlchemy/tracedecay/pull/270))
- *(claude)* write schema-required marketplace registration fields ([#268](https://github.com/ScriptedAlchemy/tracedecay/pull/268))

## [0.0.28](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.27...v0.0.28) - 2026-07-04

### Fixed

- *(agents)* memory digest export lifecycle ([#266](https://github.com/ScriptedAlchemy/tracedecay/pull/266))

## [0.0.27](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.26...v0.0.27) - 2026-07-04

### Other

- [codex] Improve Codex plugin hook trust doctor ([#258](https://github.com/ScriptedAlchemy/tracedecay/pull/258))

## [0.0.26](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.25...v0.0.26) - 2026-07-04

### Added

- *(analytics)* adoption analytics, diagnostics skill, hook replay ([#260](https://github.com/ScriptedAlchemy/tracedecay/pull/260))

### Fixed

- *(automation)* satisfy clippy in job_webhook reset tests ([#261](https://github.com/ScriptedAlchemy/tracedecay/pull/261))
- *(jobs)* treat a webhook reset after a full response as delivered ([#259](https://github.com/ScriptedAlchemy/tracedecay/pull/259))

### Other

- Default TraceDecay tool output to markdown ([#262](https://github.com/ScriptedAlchemy/tracedecay/pull/262))
- *(plugin)* deslop merged plugin cleanup ([#256](https://github.com/ScriptedAlchemy/tracedecay/pull/256))

## [0.0.25](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.24...v0.0.25) - 2026-07-03

### Added

- *(plugin)* embed skill trees recursively + ship first support files
- *(hooks)* inject adoption contract on Claude and Kiro
- *(claude)* ship a Claude Code plugin bundle + sync skills

### Fixed

- *(build)* fail codegen clearly on a non-UTF-8 support file
- *(kiro)* recognize the legacy steering marker on lifecycle ops
- *(cursor)* sweep retired skills from the live bundle
- *(claude)* escape hook path, settings guards, clean replace
- *(plugin)* retarget cursor legacy-sweep test at retired skills
- *(skills)* scope legacy-block fallback to single-host uninstall
- *(skills)* remove staged overlay dir on failed swap
- *(lsp)* return diagnostics for suppress-empty servers
- *(jobs)* block IPv4-mapped/embedded IPv6 webhook SSRF targets
- address Claude review findings
- *(lsp)* relax initialize timeout floor

### Other

- dedup installer helpers and simplify marked-block splicing ([#254](https://github.com/ScriptedAlchemy/tracedecay/pull/254))
- *(git)* resolve git binary once via cached git_program() ([#253](https://github.com/ScriptedAlchemy/tracedecay/pull/253))
- *(hooks)* make hook_events git spawns resilient under load
- *(cursor)* seed retired-skill sweep tests with tracedecay markers
- *(plugin)* merge memory skills + split message_search lanes
- *(plugin)* re-express cursor dispatchers as native slash commands
- *(plugin)* collapse host bundles into one plugin/ tree
- speed up slow junit cases

## [0.0.24](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.23...v0.0.24) - 2026-07-03

### Added

- inject fact-store memory into Codex and Cursor hook context ([#229](https://github.com/ScriptedAlchemy/tracedecay/pull/229))
- *(automation)* combined reflector+skill scheduler pass (Hermes G9/R7)
- *(cli)* enforce MCP tool CLI/skill parity and rich subcommand help

### Fixed

- *(lcm)* default transcript reads to all providers
- *(sessions)* advance Claude cursor for filtered transcripts ([#241](https://github.com/ScriptedAlchemy/tracedecay/pull/241))
- *(lcm)* run DB-side GC phases when the payload dir is missing
- *(sessions)* preserve worktree routing metadata
- *(ci)* harden cross-worktree provenance tests
- *(sessions)* route cross-worktree provenance
- *(sessions)* preserve transcript location metadata
- *(codex)* preserve branch context in transcript metadata
- *(agents)* require tracedecay local exports
- *(lsp)* bound diagnostics refresh hangs
- *(sessions)* normalize activity timestamps
- satisfy clippy pedantic lints in windows read retry
- *(sync)* retry transient Windows file locks in read_source_file

### Other

- *(mcp)* isolate dashboard fixture storage
- Merge remote-tracking branch 'origin/master' into codex/export-approved-skills
- Merge remote-tracking branch 'origin/master' into codex/hermes-parity-r9-user-jobs
- Merge remote-tracking branch 'origin/master' into codex/skill-adoption-babysit
- Merge remote-tracking branch 'origin/master' into codex/hermes-parity-r8-memory-digest
- Merge remote-tracking branch 'origin/master' into codex/mcp-connection-root-routing
- Merge remote-tracking branch 'origin/master' into codex/hook-session-route
- *(sessions)* clarify activity timestamp units
- Merge pull request #218 from ScriptedAlchemy/codex/activity-coupled-triggering
- Merge pull request #226 from ScriptedAlchemy/codex/hermes-parity-r10-outcomes
- Merge pull request #213 from ScriptedAlchemy/codex/tool-skill-cli-parity
- *(cli)* trim tool help test commentary

### Added

- Claude Code installs now register `SessionStart` and `PostToolUse` lifecycle hooks, matching the freshness/steering coverage Cursor, Codex, and Kiro already had: `SessionStart` reports index freshness and injects the LCM context-recovery hint after compaction; `PostToolUse` notifies the daemon for targeted incremental sync after edits and shell commands. Existing installs pick the hooks up via the post-upgrade backfill or `tracedecay doctor`.
- The CLI-fallback steering ("if MCP fails, use `tracedecay tool ...`") now reaches every host with a prompt-rules surface: Claude Code, Copilot/VS Code, Gemini, OpenCode, Kimi, Vibe, and Kiro, instead of only the Cursor rule and Codex session hook.

### Fixed

- **`serve` no longer exits when project resolution fails at startup**. MCP hosts (Cursor especially) never retry a failed server spawn, so one startup exit over a recoverable config problem (uninitialized project, ambiguous global fallback, bad `--path`) turned every later tool call in the session into "Timed out waiting for connection". `serve` now stays alive in a degraded mode: it completes the MCP handshake, lists the real tools, and answers each tool call with an actionable error naming the failure, the fix, and the `tracedecay tool …` CLI fallback. It rechecks the project on every tool call and recovers in-session once `tracedecay init` (or a corrected path) makes resolution succeed, no server toggle or window reload needed.
- **`serve` now tolerates a literal unexpanded `--path ${workspaceFolder}`**. Cursor's headless agent-session MCP scopes spawn the plugin's serve command without expanding the template variable and never retry the failed scope, which surfaced as "Timed out waiting for connection" on every tool call. `serve` now discards an unexpanded `${...}` template value with a stderr warning and falls back to project discovery where possible, requiring a unique registered project when discovery reaches the global registry in this mode. Rationale and details in `cursor-plugin/README.md`.

### Added

- **`tracedecay doctor --agent cursor` now diagnoses dead Cursor MCP scopes**, best-effort scan of Cursor's recent MCP logs for tracedecay spawn failures (literal unexpanded `${workspaceFolder}` paths, `Connection failed: MCP error -32000`, degraded-mode notices) with concrete remediation ("toggle the MCP server in Cursor Settings → MCP or reload the window"), plus a plugin-bundle-version-vs-binary-version staleness check that points at `tracedecay update-plugin`.

## [0.0.23](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.22...v0.0.23) - 2026-07-02

### Other

- Merge pull request #204 from ScriptedAlchemy/codex/winperf-flakes-20260702

## [0.0.22](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.21...v0.0.22) - 2026-07-02

### Other

- *(test)* cut hidden per-test costs in lib and bin unit suites

## [0.0.21](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.20...v0.0.21) - 2026-07-02

### Fixed

- ride out daemon restarts in MCP daemon clients

### Other

- Merge remote-tracking branch 'origin/master' into codex/self-improve-20260701
- Merge remote-tracking branch 'origin/master' into codex/update-daemon-reconnect
- Merge pull request #173 from ScriptedAlchemy/codex/daemon-incremental-sync
- address plugin skill contract review findings
- add canonical skill frontmatter parser
- add plugin skill contract checks

### Other

- isolate the test suite from the real `~/.tracedecay` profile by default

## [0.0.20](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.19...v0.0.20) - 2026-07-01

### Other

- trim more Windows hotspot fixtures

## [0.0.19](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.18...v0.0.19) - 2026-07-01

### Fixed

- dedupe tool descriptor hints separately
- strengthen TraceDecay tool discovery hints
- handle daemon hook review followups
- resolve worktree registry context by identity
- prefer crates.io for cargo updates

### Other

- daemon-owned hook event notifications
- [codex] Fix automation retry and fact curation policy ([#161](https://github.com/ScriptedAlchemy/tracedecay/pull/161))
- Simplify session provider ingest selection
- scope message search catch-up
- speed up Windows shard fixtures

## [0.0.18](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.17...v0.0.18) - 2026-07-01

### Added

- add daemon dashboard project selector

### Fixed

- refresh selected project cache
- harden dashboard project selection
- reject scoped project mutations before state load
- isolate selected dashboard project state

### Other

- Merge remote-tracking branch 'origin/master' into codex/tracedecay-followup-diagnostics
- trim Windows fixture overhead
- simplify selected project cache
- speed up windows rust checks ([#148](https://github.com/ScriptedAlchemy/tracedecay/pull/148))

## [0.0.17](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.16...v0.0.17) - 2026-06-29

### Other

- Add TraceDecay registry, LCM, and transcript audit improvements ([#142](https://github.com/ScriptedAlchemy/tracedecay/pull/142))

## [0.0.16](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.15...v0.0.16) - 2026-06-29

### Fixed

- allow project selectors by unique basename
- improve daemon telemetry and automation parsing

## [0.0.15](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.14...v0.0.15) - 2026-06-27

### Fixed

- resolve profile stores in daemon tool calls

## [0.0.14](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.13...v0.0.14) - 2026-06-27

### Fixed

- handle dynamic tool help

## [0.0.13](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.12...v0.0.13) - 2026-06-26

### Added

- add dashboard automation controls
- add dashboard automation APIs
- expose automation through mcp tools
- add self-improving automation foundation
- support linked worktree store resolution

### Fixed

- avoid lazy sync for read-only MCP tools
- refresh Hermes dashboard automation routes
- reject duplicate managed skill drafts
- dedupe mcp skill view analytics
- preserve automation clears and run ids
- catalog Codex goal context response items
- preserve serve remote store fallback

### Other

- simplify PR 131 wording
- document self-improving automation loops
- simplify dashboard skill api errors
- simplify managed skill mcp handler lookups
- tune Windows CI runtime
- lower precompact summary cap
- harden Windows CI timing paths
- Merge pull request #121 from spa5k/feat/worktree-native-store-resolution
- share git common dir resolution
- document linked worktree store resolution

### Added

- support linked git worktrees resolving the initialized repository store by git common directory

## [0.0.12](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.11...v0.0.12) - 2026-06-24

### Fixed

- avoid WAL teardown on Windows ([#118](https://github.com/ScriptedAlchemy/tracedecay/pull/118))
- disable graph DB mmap before WAL ([#117](https://github.com/ScriptedAlchemy/tracedecay/pull/117))
- disable GlobalDb mmap on Windows ([#115](https://github.com/ScriptedAlchemy/tracedecay/pull/115))

## [0.0.11](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.10...v0.0.11) - 2026-06-24

### Added

- make update refresh plugins and daemon

### Fixed

- simplify compact path list rendering
- keep daemon MCP proxy alive across restarts
- *(db)* disable SQLite mmap on Windows to stop teardown crash

## [0.0.10](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.9...v0.0.10) - 2026-06-24

### Fixed

- satisfy clippy on profile branch
- handle unresolved profile store lookups

### Other

- remove redundant clippy suppressions
- Centralize profile-scoped branch tracking

## [0.0.9](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.8...v0.0.9) - 2026-06-23

### Other

- Fix Hermes JSON dispatch and Windows fixture teardown
- Merge master into MCP response rendering
- Return structured clean commit context
- Deslop MCP response rendering
- Allow Cursor subagents with TraceDecay installed
- Compact remaining machine-tool JSON for format consistency
- Green the suite after MCP markdown-default change
- Document MCP response format changes
- Add markdown rendering for MCP tool responses

### Changed

- **Markdown is now the default MCP tool output format.** Read/list/analysis/context tools (≈70 tools across `search`, `callers`, `callees`, `impact`, `outline`, `body`, `status`, `complexity`, `hotspots`, `health`, `test_map`, `pr_context`, …) now return compact markdown, bullets and GitHub-flavored tables, instead of pretty-printed JSON. Markdown is denser (no per-row key repetition, no brace/indentation overhead), scans better for models, and pushes responses away from the 15K-char truncation cliff. Symbol identifiers (`node_id`, `qualified_name`, `signature`) are preserved inline in backticks so follow-up calls (`body`/`callers`/`callees`) still chain cleanly. `tracedecay_context` was already markdown and is unchanged for the default path.
- **New `format` argument** on every markdown-capable tool: pass `format: "json"` to get compact machine-readable JSON (for programmatic consumers); the default is `format: "markdown"`. Unrecognized values fall back to markdown.
- **JSON output is never pretty-printed anymore.** Tools that intentionally stay JSON (edit primitives, `dashboard`, `fact_store`/`fact_feedback`, retrieval handles, and the LCM/session lifecycle tools) now emit compact `serde_json::to_string` rather than `to_string_pretty`, a ~30–40% byte reduction with no semantic change. `tracedecay_files` (grouped/flat text) and `tracedecay_type_hierarchy` (text tree) already returned dense text and are unchanged.
- Shared `src/mcp/tools/render.rs` module centralizes format selection, format-aware truncation, and the generic JSON→markdown renderer used by tools without a bespoke layout.

## [0.0.8](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.7...v0.0.8) - 2026-06-23

### Other

- Address aggregate review follow-ups
- Stabilize hook hint dedupe across layout races
- Stabilize merged PR stack
- Honor git work-tree after -C in hooks
- Record hook hints and steer new subagents

## [0.0.7](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.6...v0.0.7) - 2026-06-22

### Fixed

- reset codex compaction depth on replay

## [0.0.6](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.5...v0.0.6) - 2026-06-21

### Added

- add compression context recovery hints

### Fixed

- fix Windows global registry test races
- fix registry repo identity matching
- fix cleanup policy docs
- fix Hermes profile storage routing
- fix Hermes profile storage routing
- fix dashboard store and savings calculations
- fix plugin contract tests
- fix storage registry and session routing

### Other

- remove legacy daemon names
- Clean up CI docs and legacy naming
- remove legacy Hermes provider alias
- Update Hermes and plugins for unified stores
- Update dashboard for unified stores
- Add unified storage session backends

## [0.0.5](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.4...v0.0.5) - 2026-06-20

### Fixed

- *(dashboard)* refresh shell source stamp
- *(branch)* harden auto tracking under contention
- *(branch)* auto-track active tracedecay branches
- *(dashboard)* tighten dist freshness checks
- *(build)* refresh dashboard deps during auto rebuilds

### Other

- *(dashboard)* trim primitive comments
- *(dashboard)* real React imports, stale-dist build guard

## [0.0.4](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.3...v0.0.4) - 2026-06-20

### Fixed

- *(migrate)* verify sqlite artifacts logically
- *(storage)* stabilize profile storage workflows
- *(storage)* add profile storage foundations

## [0.0.3](https://github.com/ScriptedAlchemy/tracedecay/compare/v0.0.2...v0.0.3) - 2026-06-19

### Fixed

- *(deps)* remove unused dependencies

### Other

- stabilize Windows GC test and cancel stale runs


## [0.0.2] - 2026-06-18

### Changed
- **Project renamed to TraceDecay.** The crate, binary, CLI command, and MCP server are now `tracedecay`, and the MCP tools are prefixed `tracedecay_*`. The data directory is now `.tracedecay/`, and environment variables use the `TRACEDECAY_*` prefix. All entries below predate the rename and intentionally retain their historical names.
- **Version reset for the rebranded crate.** `tracedecay` now restarts at `0.0.2` as a fresh crate line; `0.0.1` is already occupied on crates.io by the name-reservation placeholder, so `0.0.2` is the first publishable release number.

### Added
- **Local web dashboard (`tracedecay dashboard` + `tracedecay_dashboard` MCP tool).** A self-contained axum server with compile-time-embedded UI assets serving three tabs: **Holographic Memory** (fact/entity/bank inspector, 2D PCA semantic map, association graph, phase-cosine similarity explorer with brushable histogram, and feature-flagged curation), **LCM** (overview, FTS search with role/source/session facets, session/node drilldowns, timeline, compression analytics over the global DB), and **Code Graph** (overview analytics plus a force-directed canvas explorer with search-to-focus, progressive neighbor expansion, callers/callees, filters, and shortest-path mode). CLI flags: `--path`, `--host`, `--port` (0 = auto, parseable URL on stdout), `--open`. The `tracedecay_dashboard` MCP tool starts/stops the same server as a background task and returns the URL. `GET /api/capabilities` advertises feature flags (`memory`, `lcm`, `graph`, `curation`, `llm_curation`) for host/UI feature detection. Dark + light themes, responsive down to ~420px.
- **Memory curation with hard-delete semantics.** `POST /api/plugins/holographic/curate` proposes (dry-run) or applies similarity-based deduplication: the lower-trust fact of each `likely_duplicate` pair is permanently deleted via the canonical store path (FK-cascaded entity links, FTS trigger cleanup, bank dirty-marking), no archive state, no restore. `POST /curate/apply` exposes a generic delete/merge ops contract for external (e.g. LLM-backed) planners; per-op failures are reported per-op. Migration v13 only cleans up a never-shipped archive-column experiment from local dev databases.
- **Hermes wrapper for the dashboard.** `dashboard/hermes-wrapper/` (canonical; deployed to the hermes-agent working tree) reverse-proxies `/holographic/*`, `/lcm/*`, and `/graph/*` to a spawned or externally configured tracedecay dashboard, re-hosts the same UI bundles under the combined "TraceDecay" tab, layers an optional LLM curation planner on the `/curate/apply` contract, and hardens the subprocess lifecycle (stderr drain, parent-death signal, spawn-failure backoff).
- **Dashboard build + test infrastructure.** `dashboard/` npm workspace (esbuild) building all bundles, 16 frontend unit tests (`node run-unit-tests.mjs`), Playwright smoke (`npm run smoke -- --expect-lcm=empty|non-empty`), Rust integration suites (`tests/dashboard_api_test.rs`, `dashboard_lcm_fixes_test.rs`, `dashboard_graph_api_test.rs`, `mcp_dashboard_tool_test.rs`), a dashboard CI job, and `build.rs` rerun-if-changed guards so frontend dist changes force re-embedding.
- **Curation previews survive dashboard restarts.** The last dry-run curation plan is mirrored to a `.tracedecay/dashboard/curation_preview.json` sidecar and re-hydrated when the server starts; applying curation (or any `/curate/apply` mutation) clears both the in-memory copy and the sidecar. The `GET /curation/preview` API shape is unchanged, and staleness is still recomputed against the live fact count on every read.
- **`tracedecay install --agent hermes` deploys the dashboard plugin page.** The Hermes wrapper (manifest, `plugin_api.py` reverse proxy, and the UI bundles, all embedded in the binary, no source checkout needed) is now written to `<hermes_home>/plugins/tracedecay/dashboard/` as part of the default install, where Hermes' dashboard-plugin discovery (stock and forked) picks it up as a "TraceDecay" tab with Memory / LCM / Code Graph / Savings sub-tabs. The deployed proxy bakes in the installing binary path and the profile's pinned `project_root` as spawn-mode defaults (`TRACEDECAY_BIN` / `TRACEDECAY_DASHBOARD_PROJECT` env vars still win); reinstalls preserve the pin, `--no-dashboard` opts out (and removes a previous deploy), and uninstall cleans the page up. The wrapper also gained the Savings sub-tab (`/savings/*` proxy to `/api/plugins/savings/*`). On Hermes versions without dashboard-plugin discovery the deployed directory is inert.
- **Dashboard assets build themselves on fresh checkouts.** When the embedded `dashboard/*/dist` bundles are missing, `build.rs` now runs the frontend build automatically (`npm ci`, falling back to `npm install`, then `npm run build`) with progress reported as build warnings, so `cargo build` / `cargo install --path .` work from a clean clone. If npm is unavailable, the build still fails fast with actionable instructions. `Cargo.toml` switched to an explicit `package.include` whitelist that ships the prebuilt dist bundles inside the crate package, making `cargo package`/`cargo publish` verifiable and letting crates.io/docs.rs builds proceed with no Node.js toolchain. The release workflows (`release.yml` build + publish-crate jobs, `release-beta.yml`) gained the same dashboard prebuild step as CI.

- **Tokenizer-backed cost tier for the Savings & Cost tab (`token-counting` feature, on by default).** When transcripts carry no usage counters (all Cursor stores, verified to contain none, plus cline/vibe and any Codex/Claude rows without usage), stored message text is now counted with a real BPE tokenizer (tiktoken-rs, `o200k_base`/`cl100k_base`) instead of the chars/4 heuristic: exact for OpenAI-family models, a labeled `≈` approximation for vendors without a public tokenizer (Claude/Gemini). The API gains a third `cost_basis` value `"tokenized"` (between `"actual"` and `"estimated"`; `"mixed"` semantics unchanged), additive `tokenized` token blocks, `tokenized_messages` counts, and per-model `tokenizer` provenance (`{"encoder", "exact"}`); the UI shows tier badges and an updated methodology note. Counts are cached per message (in-process map + a `dashboard_token_counts` sidecar table in the global accounting DB, keyed by message identity with a text-length guard) and pre-warmed in the background at dashboard startup, so 15k+-message stores pay the BPE pass once instead of per request. Disable the feature for a leaner binary (~4 MB embedded vocabularies, lazily decoded), everything degrades to the chars/4 tier.

### Fixed
- **The savings ledger records by default again, the Savings tab is no longer empty while lifetime counters grow.** The holographic-fact-store commit made the MCP server's global accounting DB opt-in via `TRACEDECAY_ENABLE_GLOBAL_DB`, which silently disabled `savings_ledger` writes (and worldwide-counter flushes) for every default install: tool calls still printed `tracedecay_metrics` lines and CLI paths kept growing `projects.tokens_saved`, but the dashboard showed "ledger calls: 0 / no events yet". Global accounting is now **on by default**; opt out with `TRACEDECAY_DISABLE_GLOBAL_DB=1` (set automatically for cargo-launched processes via `.cargo/config.toml` so test runs stay hermetic) or `TRACEDECAY_ENABLE_GLOBAL_DB=0`, with an explicit `TRACEDECAY_ENABLE_GLOBAL_DB=1` always winning. The dashboard now also surfaces the gate verdict (`savings.recording` in the overview API, a `recording: on/off` badge, and an honest explanation when the ledger is empty, including the "restart your MCP server to pick this up" case) instead of an unconditional "no events yet". Covered by a default-on ledger regression test plus env-precedence unit tests; long-running MCP servers must be restarted/reloaded to pick up the fix.
- **Hermes wrapper spawn mode no longer drops its child server after idle periods.** The wrapper's Linux parent-death guard (`PR_SET_PDEATHSIG`) fires when the *thread* that forked the child exits, and FastAPI sync endpoints run on anyio threadpool workers that are reaped after ~10s idle, so the spawned `tracedecay dashboard` was SIGTERMed shortly after quiet spells (surfacing as intermittent 502 "connection reset by peer" on the next tab click). `plugin_api.py` now spawns from a single long-lived worker thread, binding the child's lifetime to the Hermes host process as intended.
- **Hermes wrapper cold starts no longer 502.** After spawning, the wrapper now waits (bounded, 30s) for the engine's `/api/capabilities` to answer before proxying the first request, returns a clear `503` with `Retry-After` if the engine truly fails to come up, and transparently retries GET proxies once after re-resolving the upstream (which reaps and respawns a dead child). POSTs are never retried so curation applies cannot run twice.
- **Fallback branch DBs are now read-only for sync/index writes.** `tracedecay sync`, lazy single-file syncs, and full indexing now refuse to write when the active git branch is being served from an ancestor branch database, preventing branch-only files from being indexed into the fallback DB.
- **`tracedecay install --agent hermes` generates a plugin that loads on newer Hermes hosts.** Four generator/installer fixes: (1) the generated `TraceDecayContextEngine` implements the now-abstract `update_from_response(usage)` method (normalizes `prompt/input`, `completion/output`, and `total` token counts into `last_*_tokens` attributes), so plugin load no longer dies with `Can't instantiate abstract class`; (2) the skill registers under the bare name `tracedecay`, newer Hermes derives the namespace from the plugin and rejects `:` in skill names; (3) the installer now matches the existing indentation of `plugins.enabled`/`plugins.disabled` lists (Hermes writes 2-space items) instead of always inserting 4-space items, which produced unparseable mixed-indent YAML; and (4) flow-style empty lists (`disabled: []`, which Hermes itself writes) are accepted instead of failing with "unsupported Hermes plugins config", an empty `enabled: []` is rewritten to a block list. The generated context engine additionally honors a `project_root` config key so profiles can pin the indexed project (explicit host kwargs win; the session cwd stays the last fallback).
- **`tracedecay install --agent hermes --project-root <abs path>` pins a profile's plugin to one project.** The pin is written into the generated plugin (`PINNED_PROJECT_ROOT` in `tools.py`): every plugin tool call then passes `--project <pin>` so memory + LCM stores resolve to `<pin>/.tracedecay/` regardless of the Hermes process cwd, and the context engine uses it ahead of cwd inference (kwargs > config > pin > cwd). Reinstalls without the flag preserve an existing pin; the flag is hermes-only, requires an absolute path, and conflicts with `--all-profiles` (pins are per-profile).
- **`tracedecay tool` now walks up from subdirectories to the nearest initialised project** when `--project` is not given, matching how `sync`, `status`, `serve`, and `dashboard` resolve project roots.
- **Cursor hook hints use the quote-aware shell parser.** `tool_hints` classified search commands with a naive `split_whitespace`, so a quoted pattern like `grep "needle -r" file` leaked a fake `-r` flag and misclassified as a recursive search. It now shares `hooks.rs`'s quote/escape-aware `shell_words` parser (single shared implementation, regression-tested).
- **Hermes generated plugin files are written atomically.** `write_text_file` now uses the write-to-`.new`-then-rename pattern (like the config writer), so a mid-write crash can no longer leave a truncated `__init__.py`/`tools.py` behind. Unsupported-config errors during install also name the exact retry command (`tracedecay install --agent hermes`).
- **v13 archive-column cleanup handles generated-column dev databases.** The migration enumerated columns with `PRAGMA table_info`, which hides GENERATED columns, so a dev DB where the abandoned archive revision left `superseded_by` as a generated column referencing `merged_into` skipped that drop and then failed with `no such column: merged_into`. The migration now uses `PRAGMA table_xinfo` and drops the columns in reverse-addition order (dependent generated columns first). Covered by a regression test seeding exactly that odd state.
- **Archive-semantics purge (policy: deleted memories are permanently hard-deleted).** Removed the last UI remnants of the never-shipped archive feature: the CurationPanel no longer recognizes/renders `archive` or `supersede` ops (neither planner can produce them; the curate ops contract is delete/merge only), the `archive` action field is gone from the frontend types, and stale Hermes-wrapper docstrings naming `archive`/`archive/{fact_id}/restore` routes were corrected. A new store-level test pins the full hard-delete cascade: `MemoryStore::remove_fact` removes the fact row, its FTS mirror row, its entity links, and its feedback events, and marks the fact's banks dirty.

## [6.1.3] - 2026-06-04

### Fixed
- **Write/exec MCP tools no longer advertise `readOnlyHint: true` (#94).** `tracedecay_replace_symbol`, `tracedecay_insert_at_symbol`, and `tracedecay_run_affected_tests` mutate source files or run a `cargo test` subprocess, but were annotated read-only via the shared `def()` helper, so harnesses that auto-approve read-only tools could edit files or compile and execute project code without prompting. They now use a new `def_rw()` helper that stamps `readOnlyHint: false`, matching the other edit tools. A regression test asserts every write/exec tool is non-read-only.

## [6.1.2] - 2026-05-30

### Added
- **Svelte extractor (`.svelte`).** Locates all `<script>` blocks (instance and `<script module>` / `<script context="module">`), blanks out template markup, and delegates to the TypeScript extractor. Symbols, interfaces, exported functions, and `$props`/`$derived` rune declarations are indexed with correct line numbers in the original file. Closes #93.
- **Astro extractor (`.astro`).** Parses the `---` TypeScript frontmatter block at the top of the file. Imports, interfaces, exported functions, and top-level `const`/`let` declarations are indexed; the HTML template body below the closing `---` is ignored. Closes #93.

### Fixed
- use OpenCode correct global rules file path (`AGENTS.md` instead of `OPENCODE.md`) (thanks @davidefossacecchi, #92)

## [6.1.1] - 2026-05-26

### Added
- **Borrowed-worktree detection on every MCP read tool.** When a git worktree is nested inside the main checkout (e.g. agent tooling that puts worktrees under `.claude/worktrees/<name>/` or `.worktrees/<name>/`), tracedecay's `discover_project_root` walks up and silently resolves the MAIN checkout's `.tracedecay/`, returning results for the wrong branch with no warning, while symbols changed only in the worktree are invisible. New `src/worktree.rs` runs `git rev-parse --show-toplevel` on the caller's CWD and on the resolved index root; when they belong to different working trees, the verbose warning is included in `tracedecay_status` and a one-line notice is prefixed to every read tool response. Detection runs once at server startup (≤2 `git rev-parse` spawns total per session). Ported from codegraph #312.
- **Catch-up sync on MCP connect.** `McpServer::new` now spawns a non-blocking task that runs `find_stale_files` + `sync_if_stale_silent` + `refresh_file_token_map` once at startup, bypassing the 30 s cooldown. Picks up changes made while the server was down, terminal `git pull`, IDE edits before the agent launched, files touched by another tool, so the first tool call sees a fresh index instead of waiting through the cooldown. Ported from codegraph #414.
- **`scripts/prepare-release.py` to auto-promote `[Unreleased]` → `[<version>]` in CHANGELOG.md.** Idempotently renames the `[Unreleased]` block to a dated `[<version>]` block at release time (Case A), or merges into a pre-existing `[<version>]` block by sub-section (Case B). Avoids the codegraph v0.9.5 failure mode where a sparse hand-staged `[<version>]` block silently shadowed the much-larger `[Unreleased]` section above it during release-notes extraction. Ported from codegraph #436. Wire into the release workflow when a version bump lands.

### Changed
- **Embedded MCP watcher replaced with on-demand staleness check (#80).** The `notify-debouncer-full` watcher was the source of severe CPU and memory pressure on large monorepos: top-level-only filtering of `IGNORED_DIRS` meant nested `apps/*/node_modules`, `packages/*/target`, `**/dist` were watched at the OS level, producing event storms and unbounded `RecommendedCache` growth (one user reported the process climbing to 19 GB before being killed). The watcher is now gone, along with the `notify-debouncer-full` dependency. Index freshness is maintained by a lazy `find_stale_files` walk (same gitignore-aware logic `sync()` uses) gated by a 30-second cooldown and invoked at the top of every MCP `tools/call`. Cost: walks on the cold tool call after a quiet window add tens of ms to milliseconds depending on repo size; in exchange, the unbounded-memory class of bug is structurally gone. Reported by @AGiorgetti and @ottob.
- **Per-file staleness banner replaces the binary "STALE INDEX" warning.** Tool responses that referenced files whose in-line sync couldn't refresh now get a focused banner naming exactly those files with their edit ages (e.g. `src/foo.rs (edited 3m ago)`) and an explicit instruction to `Read` those files directly, while telling the agent the rest of the response is authoritative. Replaces the previous all-or-nothing wording that made agents distrust the entire response. The machine-readable `tracedecay_graph_stale` marker is preserved. Ported from codegraph #428.
- **Kiro steering is loaded as a resource.** The Kiro installer now writes `~/.kiro/steering/tracedecay.md`, loads it from the managed agent's `resources` list with an absolute `file://` URI, leaves the custom-agent `prompt` unset so Kiro's default prompt is preserved, keeps MCP approval policy out of `mcp.json`, and installs permissive `tools: ["*"]` plus `allowedTools: ["@builtin", "@tracedecay"]` defaults for the managed agent.

### Fixed
- **Windows: same physical file no longer indexed twice under both path-separator variants (#87).** On Windows, sync entry points that accepted caller-supplied relative paths (`sync_if_stale`, `sync_if_stale_silent`, `sync_single_files`, `check_file_staleness`) did not normalize backslashes before hitting the DB. When an MCP tool response carried OS-native paths (`src\foo.py`) into the staleness check, the lookup missed the canonical row stored under `src/foo.py`, the file got re-indexed under the backslash variant, and the `files` table grew a duplicate row for every physical source file. Downstream tools (`god_class`, `complexity`, `dead_code`, `redundancy`, `unused_imports`) returned doubled results; the `health` `redundancy` dimension reported ~0.39 instead of ~0.50+. Fix: defensive `normalize_rel_path` (single `replace('\\', "/")`) applied at all four sync entry points, with regression tests. Reported by @xaerogonzo.

## [6.1.0] - 2026-05-25

### Added
- **`tracedecay tool <name>`, schema-driven CLI dispatcher.** Every MCP tool is now reachable from the command line through a single dynamic subcommand that introspects each tool's JSON schema and coerces `--key value` flags accordingly. `tracedecay tool` (no args) lists tools grouped by category; `tracedecay tool <name> --help` prints schema-derived parameters. Reserved flags: `--json` (raw response), `--project <path>`, `--args <json>`, `-h`/`--help`. Positional args bind to required string properties (e.g. `tracedecay tool search foo`). `@file` values are read from disk for multi-line strings. Replaces seven hand-rolled subcommands (`query`, `context`, `body`, `impact`, `callers`, `files`, `affected`); `query` is kept as an alias for the renamed `search`. New file: `src/tool_command.rs` (~729 LoC).
- **`tracedecay_find_exact_symbol` MCP tool.** Bare-name lookup against `idx_nodes_name`, a single O(log n) index probe with no BM25 ranking, no fuzzy match, no qualified-name suffix walk. Use this when the symbol name is already known; use `tracedecay_search` for relevance-ranked discovery. ~30–200 µs per lookup vs. ~700 µs for the BM25 path.
- **`tracedecay_call_chain` MCP tool.** Finds the shortest *directed* call chain between two node IDs along outgoing `calls` edges only. New `find_path_directed` BFS in `graph/traversal.rs` (the existing `find_path` is bidirectional and wrong for "how does A reach B" questions). Bounded by `max_depth` (default 8, max 20).
- **`tracedecay_file_dependents` MCP tool.** Lists every indexed file that imports or otherwise depends on the given file. Thin wrapper around the existing `TraceDecay::get_file_dependents` that was previously only reachable through `tracedecay_affected`'s test-rollup path.
- **`tracedecay_replace_symbol` MCP tool.** Symbol-aware body replacement: resolves a name via exact qualified-name match, narrows to callable kinds on ambiguity, and refuses the edit rather than picking the wrong site if more than one callable matches. Reads the file, splices the symbol's `start_line..=end_line` range with `new_source`, writes back, and reindexes the touched file. Plays the role of token-savior's `replace_symbol_source`.
- **`tracedecay_insert_at_symbol` MCP tool.** Inserts content immediately before or after a named symbol's source range, same resolution semantics as `tracedecay_replace_symbol`. `position` is `"before"` or `"after"` (default after). Plays the role of token-savior's `insert_near_symbol`.
- **`tracedecay serve --timings` flag.** When set, every `tools/call` response gains a `_meta.duration_us` field reporting the handler's pure execution time in microseconds. Lets clients (and benchmarks) attribute latency to actual query work vs. JSON-RPC / stdio / Python-parse overhead. Toggleable at runtime through the new `McpServer::set_timings_enabled` setter so embedders can flip it per-session.
- **Indexer benchmark harness** at `benchmark_data/run_benchmarks.py`, adapts `Mibayy/token-savior`'s `run_benchmarks.py` to drive both tools side-by-side on the same clone of FastAPI, sharing a random symbol sample (seed=42) so per-query rows are directly comparable. tracedecay is driven through a long-lived `tracedecay serve --timings` MCP session for the query column. Latest report (`benchmark_data/comparison-report.md`): cold index 2.9× faster, impact analysis 43× faster than token-savior.
- **tsbench fork** at `benchmark_data/tsbench/`, patch + reproduction README + per-run summary for running `Mibayy/tsbench` (token-savior's own 96-task agent benchmark) against tracedecay. First-attempt untuned result: 184/192 = 95.8% vs. token-savior's audited 97.9%. The harness rewrites `SYSTEM_PROMPT_TS` to map each token-savior tool to its tracedecay equivalent and relaxes the `--disallowedTools` list to allow `Read`/`Edit` fallback on the four task categories tracedecay has no direct tool for.
- **`docs/TRACEDECAY-VS-TOKENSAVIOR.md`**, full capability + performance comparison document covering parsing strategy (regex annotators vs. tree-sitter grammars), the 11 health-analytics tools that have no token-savior equivalent, query-latency numbers (apples-to-apples find / body / impact), the tsbench 184/192 result with per-task failure analysis, and an honest "when to use which" guide.

### Fixed
- **`tracedecay serve` no longer blocks MCP `initialize` on the watcher's filesystem walk (#84).** Constructing the embedded `notify_debouncer_full` watcher does a synchronous `walkdir` over every registered subtree to seed its file-id map. On a large JS/TS monorepo with multi-gigabyte `node_modules` / `.next` / `dist` trees this can take 30+ seconds, long enough to blow the client's `initialize` timeout. Fix: `ProjectWatcher::new` now runs inside `tokio::task::spawn_blocking` from a detached `tokio::spawn`, so `McpServer::new` returns immediately and the MCP stdio loop can answer `initialize` / `tools/list` in milliseconds. The `CancellationToken` is stored on the server up front so `shutdown` can cancel mid-walk if the agent disconnects before the watcher finishes initialising. Reported by @ottob with a sample-trace and an FSEvents-sandbox repro that left zero ambiguity about root cause.
- **`tracedecay serve` no longer runs pre-serve maintenance work (#84).** `Commands::Serve` was running `try_flush` (synchronous HTTP round-trip to the worldwide counter), `check_install_stale`, and the silent-reinstall loop over every tracked agent before the MCP stdio loop even started. All three are now gated behind `should_skip_agent_install_maintenance`, alongside `Install` / `Reinstall` / `Uninstall` / `Doctor`. Same maintenance still runs on the user's next interactive `tracedecay …` invocation.
- **`tracedecay install --agent antigravity` now registers in both the IDE config and the CLI plugin directory (#85).** Previously only `~/.gemini/antigravity/mcp_config.json` was written, leaving the Antigravity CLI (`agy`) unable to see tracedecay in `/mcp`. New: also writes `~/.gemini/antigravity-cli/plugins/tracedecay.json` with the same `{"mcpServers": {"tracedecay": {...}}}` shape. `uninstall` removes both, `doctor` reports both, `is_detected` triggers on either path. Reported by @ottob.
- **MCP `last synced N ago` warning no longer fires after a no-change sync (#86).** The warning was reading `MAX(files.indexed_at)`, which only advances when a file is actually reindexed. On quiet repos a successful `tracedecay sync` (0 added / 0 modified / 0 removed) left `indexed_at` stuck and the warning fired forever. New: the warning is computed from the `last_sync_at` metadata key, which `sync()` writes unconditionally on every successful invocation. Falls back to `MAX(indexed_at)` only when the metadata key is missing (e.g. a freshly-initialised project that has never been synced). New `TraceDecay::last_sync_timestamp()` helper exposes this for embedders. Reported by @uwe-sure.
- **`files_by_language` status output now uses real language names instead of bucketing everything as `Other`.** The SQL `CASE` in `Database::get_stats` only recognised four languages (Rust / Go / Java / Scala) and dumped everything else. Python, TypeScript, C, Swift, Kotlin, etc., into `"Other"`. Replaced with a Rust-side bucketing helper covering 46 extractor languages; Python files in the FastAPI benchmark now correctly report as `Python` instead of `Other`. Includes special-case basename matching for extensionless `Dockerfile` / `Makefile`.
- **Pre-existing breakage in `tests/mcp_server_test.rs` repaired.** The whole `test-transport`-gated integration suite (31 tests) had been silently failing to compile since `McpServer::new` switched its return type to `Arc<McpServer>`. `setup_server` and `run_server_with_messages` still expected bare `McpServer`. Switched both helpers to `Arc<McpServer>` and bumped the resource-count assertion (`tracedecay://status/files/overview/branches`) from 4 to 5 to include the newer `tracedecay://schema` resource. All 31 tests now pass.

### Changed
- **Seven hand-rolled CLI subcommands replaced by the unified `tracedecay tool <name>` dispatcher.** `query`, `context`, `body`, `impact`, `callers`, `files`, `affected` were each ~50–150 LoC of clap glue duplicating what the MCP tool already declares in its schema. All seven are gone; the same operations are reached as `tracedecay tool query …`, `tracedecay tool body …`, etc. Drops ~600 LoC of dispatch boilerplate from `src/main.rs`. `query` is kept as an alias for the renamed `search` so muscle memory still works.

### Internal
- New methods on `TraceDecay`: `get_call_chain`, `get_nodes_by_name`, `replace_symbol`, `insert_at_symbol`, plus a private `resolve_symbol_for_edit` helper that does qname-first resolution and refuses ambiguous matches rather than silently picking the wrong site.
- New method on `GraphTraverser`: `find_path_directed` (BFS that follows outgoing edges only, with `max_depth` bound).
- `McpServer` now has a `timings_enabled: AtomicBool` field with `set_timings_enabled` / `timings_enabled` accessors, toggleable per-session.
- The dispatcher in `mcp/tools/handlers/mod.rs` wraps each `handle_tool_call` invocation with `Instant::now()` when `timings_enabled` is set and injects `_meta.duration_us` into the JSON-RPC result.

## [6.0.0] - 2026-05-25

### Breaking
- **Daemon mode removed.** The `tracedecay daemon` subcommand, autostart flags (`--enable-autostart` / `--disable-autostart`), foreground mode, and all `daemon-kit`-backed service registration are gone. ~1,100 lines of platform glue (launchd plists, systemd user units, Windows SCM, PID files, UAC elevation) deleted. File-watching now lives inside the MCP server itself, it spawns a `notify`-backed watcher that runs `sync_if_stale_silent` for the duration of the agent session, and exits when the agent disconnects. Multiple MCP peers on the same project converge through the existing per-project sync lock plus `sync_if_stale_silent`'s peer-coordination check; no new primitive was needed. Users with a registered autostart service should unload it manually, see "Migration" in `docs/TRACEDECAY-WHATSNEW.md` §6.0.0.
- **`UserConfig::daemon_debounce` renamed to `watcher_debounce`.** TOML load is backwards-compatible via `#[serde(alias = "daemon_debounce")]` and any config-mutating command rewrites the file with the new name; Rust struct literals referencing the old name are a compile-time break.
- **`McpServer::new` now returns `Arc<Self>`.** The embedded watcher task captures a `Weak<Self>` so it cannot extend the server's lifetime. Embedders that bound the return value continue to compile; destructuring by value or storing into a non-`Arc` field needs to adapt.
- **`tracedecay install --agent claude` writes the modern hook shape `{type, command, args}`.** Legacy single-string `"command": "<bin> <subcmd>"` entries are detected by `tracedecay doctor` and auto-rewritten using `current_exe()` as the binary path (issue #81). This is a breaking change for any external tooling that introspects `~/.claude/settings.json` and assumed the legacy concatenated form.
- **Beta release channel disabled.** `.github/workflows/release-beta.yml` is gated behind `BETA_CHANNEL_ENABLED=false` and a `workflow_dispatch`-only trigger. The code is preserved for future revival; no `*-beta.*` versions will ship from this commit forward.

### Added
- **`tracedecay_redundancy` MCP tool (#83).** AST-level functional-duplicate detector. Computes four signals per function/method body via tree-sitter. AST shape hash, control-flow-graph hash, ordered call-sequence hash, and a 5-gram token-shingle set, then blends them into a `[0, 1]` composite similarity score (weights 0.40 / 0.25 / 0.20 / 0.15). Pairs are bucketed `definite` / `likely` / `naming_only` and ranked by score. Language-agnostic by design: kind walks use raw tree-sitter strings, so the same code path works for every supported grammar. Computation is lazy, fingerprints land in a new `node_fingerprints` table (schema v10) keyed by `(node_id, body source hash)` and persist across MCP sessions. Pairwise comparison is bucketed by body-token count (±25 % window) so it stays sub-quadratic on large repos.
- **`tracedecay_runtime` MCP tool + `tracedecay status --runtime` flag (#80).** Captures a process + database telemetry snapshot: PID, RSS, virtual size, sustained CPU% sampled over 200 ms, uptime, host CPU count, total system memory, DB / WAL / SHM file sizes, `journal_mode` PRAGMA, total indexed source bytes, node and edge counts, and a derived `db / source` bloat ratio. Lets users hitting unexpected resource pressure attach a structured snapshot to a bug report. Text report mirrors the `tracedecay status` layout; JSON output via `--json` for machine consumption.
- **`tracedecay_health` `details=true` sub-score breakdown (#82).** Returns per-dimension `{ score, interpretation, raw_count, source }` objects covering acyclicity (with `edges_in_cycles`), depth (`max_chain` / `ideal_chain`), equality (gini + textual interpretation), redundancy (`dead_count` / `total_fns`), modularity (textual label + components-after-hub-removal), and coverage discipline (`skip_test_coverage_count`). The composite `quality_signal` (geometric mean × 10 000) is preserved as the headline figure.

### Changed
- **File-watcher rewritten around `notify-debouncer-full` 0.8.0-rc.2.** Replaces the DIY tokio debounce timer with the maintained library, which coalesces rename pairs, suppresses redundant modify-after-create, and batches event bursts cross-platform. Drop-in transparent to callers. `ProjectWatcher::new(root, debounce)` signature unchanged.
- **Watcher no longer recursive-watches the project root.** Top-level entries are enumerated at startup; `IGNORED_DIRS` (`target/`, `node_modules/`, `.git/`, …) and dotdirs (`.vscode`, `.idea`, …) are *never registered as watches*, so the kernel never reports events for them. The root itself is watched non-recursively to surface new top-level directories appearing after startup. This is the primary mitigation for the high CPU/RAM symptoms reported in #80 on Windows, where `ReadDirectoryChangesW`'s per-watch buffer could be overwhelmed by churn inside a large `node_modules`.
- **Direct `notify` dependency dropped.** Pulled transitively through `notify-debouncer-full`; project_watcher imports types via `notify_debouncer_full::notify` to keep a single crate instance in the resolver graph (debouncer 0.8.0-rc.2 depends on `notify` 9.0.0-rc.4).
- **`doctor` auto-repair logic for hook entries.** Modern-shape hooks with the wrong subcommand are fixed in place (preserving the user's bin path); legacy single-string hooks are rewritten using `current_exe()` since the embedded path cannot be parsed unambiguously when it contains spaces. Breaks the doctor → install loop that issue #81 reported on Windows path-with-spaces installs.

### Fixed
- **Hook install on paths with spaces (#81).** Previously, `install --agent claude` wrote `"command": "C:/Path With Spaces/tracedecay.exe hook-pre-tool-use"` as a single string. Claude Code whitespace-splits the field, so the kernel executed `C:/Path` with arg `With` and the hook silently never fired. `doctor` correctly diagnosed the mismatch but then re-installed the same broken shape, looping forever. Switching to `{"command": "...", "args": ["hook-..."]}` sidesteps the splitter entirely. Doctor now also recognises the legacy shape as needing repair, not removal.

### Schema
- **Migration v10.** Adds the `node_fingerprints` table backing `tracedecay_redundancy`: `node_id PRIMARY KEY`, `ast_hash`, `cfg_hash`, `call_seq_hash`, `shingles` (comma-separated lowercase hex), `body_tokens`, `source_hash`. Indexed on `ast_hash` and `body_tokens` for the redundancy query's bucketed scan. As with prior migrations, opening a v9 database triggers a one-time full re-index on first open.

### Internal
- **New `src/redundancy.rs` module.** Tree-sitter walk utilities (kind-only AST hash, control-flow filtered hash, ordered call-sequence hash), token shingle generator, Jaccard similarity over sorted shingle sets, composite similarity blender, and the severity bucketing rules. Eight unit tests cover identical-body / different-structure / call-sequence-order / Jaccard self-similarity behaviour.
- **New `src/runtime_telemetry.rs` module.** `RuntimeSnapshot { process, database }` collected via `sysinfo` 0.32 + libsql PRAGMA reads. Process side requires a refresh + 200 ms sleep + refresh sequence because sysinfo reports CPU% as a delta between successive readings.
- **`TraceDecay::db_path()` accessor.** Recomputes the on-disk DB path via `resolve_db_for_branch` for diagnostics. Stable across the lifetime of an open `TraceDecay`.
- **Tool registry grew from 68 → 71 (or 67 → 70 when `ast-grep` is unavailable).** Two new entries: `tracedecay_redundancy`, `tracedecay_runtime`. The previously shipped `tracedecay_health` `details=true` schema knob is documented here for visibility.

## [5.1.2] - 2026-05-20

### Added
- **Kiro agent integration.** `tracedecay install --agent kiro` now installs the MCP server, global steering, managed Kiro agent config, default CLI agent selection, and Kiro hook mappings for prompt context, delegated tool context, and post-write re-indexing. Doctor and uninstall support are included with coverage for workspace overrides and idempotent cleanup.

### Fixed
- **Edit tool UTF-8 failure handling (#78).** `tracedecay_multi_str_replace` and `tracedecay_insert_at` no longer panic when failure previews or long anchors contain multi-byte UTF-8 characters.
- **GW-BASIC / MSBASIC2 REM stripping.** Comment extraction no longer relies on a byte-length guard; the `REM` keyword is now content-checked (case-insensitive) before slicing, eliminating a latent panic on multi-byte comment text.

### Changed
- **Shared `text::utf8_prefix_at_or_before` helper.** The UTF-8-safe byte-budgeted prefix logic introduced for the edit-tool fix is now a shared `crate::text` utility, and `context::builder` reuses it in place of its hand-rolled `is_char_boundary` walk-back.

## [5.1.1] - 2026-05-16

### Performance
- **`tracedecay_dead_code` no longer times out on chromium-scale repos.** The pre-4.14.8 form ran the leading-wildcard `LIKE '%::test'` chain inside a correlated `NOT EXISTS` on every dead-code candidate row, fast on scirs (0.097 s, 76 K `annotation_usage`) but timed out at the 25 s probe ceiling on chromium, cascade-poisoning every subsequent MCP tool call via JSON-RPC id reuse. 4.14.8's `WITH test_marker_ids AS (...)` CTE attempt regressed scirs from 0.1 s to >60 s because SQLite inlined the single-reference CTE, so the wildcard scan ran per candidate row instead of once; that attempt was reverted in 4.14.9. A first attempt that put marker ids into a single TEMP table and probed via `e2.source IN (SELECT id FROM temp.test_markers)` ALSO failed on chromium: SQLite picked `idx_edges_unique (source, target, kind)` for the correlated subquery and iterated every marker as the outer driver for every candidate (~13 K markers × ~134 K candidates ≈ 1.7 B probes), >60 s. New shape. **three-step resolve + pre-join + probe via TWO TEMP tables**:
  - `Database::collect_test_marker_ids` runs the marker `SELECT` exactly once over the `kind = 'annotation_usage'` partition (indexed via `idx_nodes_kind`).
  - `Database::populate_test_marker_temp_table` drops + recreates `temp.test_markers` (with `PRIMARY KEY` on `id` so SQLite builds a real B-tree) and bulk-inserts in 500-id chunks.
  - `Database::populate_test_annotated_targets_temp_table` joins `edges WHERE kind = 'annotates' AND source IN temp.test_markers` once, materialising "which node ids are annotated by any test marker" into `temp.test_annotated_targets` (PK on `target`). ~15 K rows on chromium.
  - `find_dead_code`'s outer SELECT then uses `nodes.id NOT IN (SELECT target FROM temp.test_annotated_targets)`, a single PK probe per candidate against a small indexed lookup table, the optimiser cannot re-shape this into a per-marker iteration.
  - Both temp tables are unconditionally dropped on the wrap path so a failed query does not leak rows to the next caller on the same connection.

  Inline comment block on `find_dead_code` documents all three prior pathologies (pre-4.14.8, 4.14.8 CTE, single-temp-table attempt) and a `DO NOT regress this` warning to forestall the next attempt.

  Verified end-to-end via the MCP probe (`scripts/mcp_probe/probe.py`) against the real chromium DB (7.5 GB, 4.4 M nodes, 206 K `annotation_usage`, 411 K annotates edges):

  | call | duration | notes |
  |---|---|---|
  | `dead_code {}` | 2.45 s | cold cache (first call after server start) |
  | `dead_code {limit: 10}` | 1.10 s | warm |
  | `dead_code {include_public: false}` | 1.10 s | warm |
  | `dead_code {path: "src"}` | 1.10 s | warm |
  | `dead_code {path: "lib"}` | 1.09 s | warm |

  Was 5/5 TIMEOUT @ 25 s pre-fix, cascade-poisoning every subsequent tool in the probe matrix. Direct `sqlite3` runtime measurement (no MCP layer): 0.75 s end-to-end (markers 42 ms → targets 102 ms → main 600 ms). On scirs (76 K `annotation_usage`): 0.6 s end-to-end, a regression-acceptable trade-off vs. the 0.097 s pre-4.14.8 baseline given that chromium went from >25 s timeout to <1.1 s steady-state. The synthetic regression test `tests/graph_test.rs::dead_code_marker_resolve_is_single_pass` (50 K `annotation_usage` / 5 K functions) runs in 1.3 s release / 3.6 s debug with a 5 s assertion ceiling.

## [5.0.0] - 2026-05-16

The largest functional jump since 4.0: nine new MCP tools, a cross-session response cache, and a schema-level rework of containment.

### Added

- **`tracedecay_read`**, mode-aware file read (`full`, `lines`, `map`, `signatures`) with cross-session cache. `map` and `signatures` are graph-only, no source bytes are touched. A re-call on an unchanged file returns a ~30-token `{"unchanged": true, …}` stub. The cache key folds `last_sync_at` for graph-backed modes so a force-reindex correctly invalidates derived rows.
- **`tracedecay_outline`**, flat list of every top-level symbol in a file, with optional kind filter. The cheapest way to orient before zooming into a large file.
- **`tracedecay_implementations`**, find every type implementing a given trait, or every body of a given method name. Returns method bodies with signatures.
- **`tracedecay_unsafe_patterns`**, surface `.unwrap()` / `.expect()` / `panic!` / `todo!` / `unimplemented!` / `unsafe { }` sites with an `in_test` flag. Word-boundary matching avoids `.unwrap_or` false positives; an `exclude_tests` option skips test-shaped paths.
- **`tracedecay_diagnostics`**, runs the project's compile / type checker (cargo / tsc / pyright) and returns structured errors mapped to graph nodes. Replaces the recurring "shell out → parse text → read file" loop with one structured response. Cargo target dir is forced to `.tracedecay/target/` so it can't race with the user's interactive cargo runs.
- **`tracedecay_config`**, query TOML / JSON config files by dotted key path. Single file (`path`) or glob (`glob`); returns parsed value plus a heuristic line number. DB-free, works on uninitialized projects.
- **`tracedecay_signature_search`**, find functions / methods by signature shape: return type, parameter substring, async flag, path filter. All filters AND-compose.
- **`tracedecay_constructors`**, locate every literal-instantiation site of a struct (`Foo { … }`) and report which fields each site sets, plus `missing_fields` relative to the struct's current definition. The classic "I added a required field, what breaks?" question. String- / char-literal awareness and `match` / `if let` / `while let` pattern filtering keep the result list clean.
- **`tracedecay_field_sites`**, partition every `.<field>` reference into reads and writes. Writes include `=`, compound assignments, and `&mut x.field` borrows; `==` and `=>` correctly count as reads.
- **`tracedecay bench` colored console output**, default `tracedecay bench` is now a fixed-width colored table instead of a markdown dump. Compact `k` / `M` numeric units; savings percentages colored by tier (green ≥80 %, yellow ≥50 %, red <50 %); aggregate footer in the same tier color. `--json` is unchanged.

### Changed

- **Schema v9: cross-session response cache.** New `read_cache` table keyed by `(project_id, session_id, file_path, mode, args_hash)` with `mtime_ns` for freshness. Backs `tracedecay_read`.
- **Schema v9: `Contains` edges denormalized into `nodes.parent_id`.** The same migration folds containment off the edges table and onto a new column. Cleaner queries. `get_children_of(parent_id)` is one indexed lookup, and the read-only SQL layer no longer has to filter by edge kind for every "find members of this container" question. Extractors keep emitting `Contains` edges as before; the storage layer hoists them into `parent_id` at insert time and skips persisting the row.

### Migration notes

- **v9 is forward-only.** First sync after upgrade auto-applies the migration, populates `parent_id` from existing `Contains` rows, and deletes those rows.
- **Recovery path: `tracedecay sync -f`.** If a downstream consumer still queries `Contains` edges directly (none of the in-repo tools do), force-sync rebuilds the graph from source under the new schema.
- External SQLite consumers reading the `edges` table should switch from `kind='contains'` filters to `nodes.parent_id` joins.

## [4.14.11] - 2026-05-16

### Performance
- **Same `node.child(i)` O(N²) trap fixed in `batch_extractor.rs`.** `visit_top_level`, `visit_label`, `extract_docstring`, and `extract_label_call_sites` all walked top-level children of the Batch program via `root.child(i)` in an index loop. Refactored: `visit_top_level` materialises children once into a `Vec<TsNode>` via cursor (`collect_children` helper) and downstream helpers take `&[TsNode]` + index instead of `(root, index)`. One O(N) allocation up front, O(1) lookups thereafter, no behavior change.
- **Same trap fixed in `powershell_extractor.rs::find_descendant_by_kind`.** The iterative DFS pushed children with `current.child(i)` in a `for i in (0..N).rev()` loop. Replaced with a `TreeCursor` walk + `stack[start..].reverse()` to preserve first-child-pops-first order, matches the `complexity.rs::push_children` pattern from 4.14.10.
- **Same trap fixed in `clojure_extractor.rs::extract_calls`.** Top-level form iteration over `list_lit` children used `node.child(i)` indexed loop. Replaced with cursor stepping (with `goto_next_sibling` `skip` times for the `skip` parameter). Particularly relevant on Clojure files with hundreds of top-level forms.
- **Same trap fixed in `cobol_extractor.rs::visit_procedure_division`.** The seed pass that collects PROCEDURE DIVISION children into a `Vec` for multi-pass paragraph grouping used `node.child(i)` in a loop, bites on monolithic COBOL files with many paragraphs. Switched to cursor walk; same O(N) materialisation, O(1) downstream indexing.

## [4.14.10] - 2026-05-16

### Performance
- **`count_complexity` (called from every extractor on every function) no longer hits an O(N²) trap on high-fanout AST nodes.** The body-walk in `src/extraction/complexity.rs` seeded its stack and pushed children with `node.child(i)` inside a `for i in 0..N` loop. Tree-sitter's `node.child(i)` is **O(i)**, it walks the linked sibling chain from the first child, so the seed + per-pop push pair was O(N²) for every node along the way. On `kernel/bpf/verifier.c` (20 K lines, monster switch statements with thousands of cases) a single `tracedecay init` showed the progress bar wedged on that one file long enough that users reported it as "stuck"; chromium had files taking ~3 min individually. New `push_children` helper uses a `TreeCursor` (O(1) per sibling step) and reverses the appended slice so LIFO pop order still produces left-to-right traversal. Same fix applied to `extract_call_name`, `extract_macro_name`, and `rightmost_identifier`, all three did the same O(N²) `child(i)` scan over identifier candidates. Measured on `verifier.c` after the fix: 78 ms end-to-end (file read + parse + extract). Includes `examples/bench_extract.rs` so you can re-measure with `cargo run --release --example bench_extract <path-to-c-file>`.

## [4.14.9] - 2026-05-16

### Fixed
- **Revert the 4.14.8 `find_dead_code` CTE refactor, it was a massive regression on real repos.** 4.14.8 moved the test-marker name match into `WITH test_marker_ids AS (...)` thinking that would amortise the leading-wildcard `LIKE`. In practice SQLite does not always materialise a single-reference CTE, and `e2.source IN (SELECT id FROM test_marker_ids)` inside a correlated `NOT EXISTS` degenerated into a per-row scan of the full `annotation_usage` table. On scirs (76 K annotation_usage rows, 153 K annotates edges) `tracedecay_dead_code` went from **0.097 s** (pre-4.14.8) to **>60 s timeout**, which hung the MCP probe matrix, every subsequent tool then appeared to time out because the late response poisoned the JSON-RPC id matching (the cascade caveat in `scripts/mcp_probe/README.md`). The original `JOIN nodes a ON a.id = e2.source` form works because `idx_edges_target_kind` narrows to the (typically 0-3) annotates edges per candidate first, then joins via the nodes PK, so the LIKE only runs on that small per-candidate slice. A `Do NOT lift this into a CTE` comment is left at the call site so future refactors don't repeat the mistake. Other 4.14.8 perf changes (SCC frame clone, multi-source BFS, lines cache, dedup'd FTS terms, file-content cache, cycle-path borrowing, inheritance-depth CTE shape, has_bare_call fast path, placeholder builder) are kept as-is.

## [4.14.8] - 2026-05-16

### Performance
- **Tarjan SCC no longer clones the entire neighbor list per edge visited.** The iterative DFS in `graph/scc.rs` used `work.last_mut().cloned()` on each loop iteration, that deep-copies the top tuple `(node, neighbors, idx)` including the whole `Vec<N>` of neighbors, once per neighbor visited (so ~`out-degree × visits` full Vec clones during a node's life). Rewrote the loop to peek the top frame with `work.last_mut()` and clone only the two values actually needed (`node` and `next`) before any `work.push(...)`. Every SCC consumer benefits: `tracedecay_circular`, `tracedecay_port_order`, and (since 4.14.7) `tracedecay_recursion`.
- **`tracedecay_diff_context` walks the impact radius once for the union of modified symbols, not once per symbol.** The old loop called `get_impact_radius(node.id, depth)` for every modified node, each call ran an independent BFS from scratch, so any downstream node reachable from K modified ancestors got re-traversed K times. New `GraphTraverser::get_impact_radius_multi(seed_ids, max_depth)` does one BFS seeded with all modified node IDs and a single shared `visited` set; the result has every reachable node visited at most once. Surfaces as `TraceDecay::get_impact_radius_multi`. Particularly impactful on diamond-dependency hotspots (shared utility files reachable from every changed module).
- **`tracedecay_recursion` caches source-file lines instead of re-splitting on every self-edge check.** `is_direct_self_call` was caching the raw `String` source but then doing `let lines: Vec<&str> = source.lines().collect();` on each call, for a 10 k-line file with N self-edges, that's N × 10 k allocations purely to throw away. Cache changed to `HashMap<String, Option<Vec<String>>>` so the line vector is built once per file.
- **`tracedecay_recursion` cycle-path DFS uses borrowed `&str` and stops once the limit is hit.** `cycle_path_for_scc` / `dfs_cycle_path` previously used `Vec<String>` / `HashSet<String>` on hot paths, allocating a `String` per neighbor visit even though every id already lived in `scc_set`. Switched to `&str` borrows over the SCC's existing storage. The outer loop also sorts SCCs by length first and short-circuits as soon as `cycles.len() == limit`, so we no longer enumerate every cycle in a giant mutually-recursive graph before truncating.
- **`tracedecay_inheritance_depth` CTE collapses the hierarchy before joining `nodes`.** The recursive CTE produced one row per (leaf, depth) pair across the full hierarchy; the outer SELECT then ran the `file_path LIKE ?` filter over all of them. Wrapped the hierarchy in a `leaf_depths` CTE that `GROUP BY leaf_id` first, so the path filter and node join only see distinct leaves.
- **`tracedecay_dead_code` resolves the test-marker annotation set in a single CTE pass.** Each candidate dead-code row previously re-evaluated `a.name LIKE '%::test'` (and three more leading-wildcard `LIKE`s), none of those can use an index, so the cost scaled with `dead-candidates × annotation_usage`. New `WITH test_marker_ids AS (…)` resolves the marker ids once; the dead-code subquery then checks `e2.source IN (SELECT id FROM test_marker_ids)`.
- **`ContextBuilder::find_entry_points` deduplicates FTS terms across the five search rounds.** Full query, extracted symbols, stem variants, and agent-provided extra keywords overlap heavily (e.g. `symbol "foo"` and `keyword "foo"` produce identical FTS results); each duplicate term cost a full DB roundtrip on the single-connection libsql. Terms are now collected into one ordered, deduplicated list before any `search_nodes` calls, original priority preserved (full query → symbols → stems → keywords) so the `cap`-based early exit still favours higher-signal terms first.
- **`ContextBuilder` reads each source file at most once per `build_context`.** Both `extract_code_blocks` and `merge_adjacent_blocks` previously called `get_code(node)` which did its own `fs::read_to_string` per call; merging K adjacent blocks meant K disk reads of the same file. Introduced `get_code_cached(node, file_cache)` that consults a shared `HashMap<String, Option<String>>`; `build_context` allocates one cache for the request and threads it through both phases.
- **`has_bare_call` short-circuits lines with no `(` and rejects substring matches on both identifier boundaries.** Common short names like `new` / `get` / `len` triggered `line.match_indices(name)` over the full line and then filtered post-hoc, pathological on comment/docstring lines that mention the name without calling it. Added a `line.contains('(')` fast path plus an after-byte identifier-boundary check (so `new` no longer pre-matches inside `newer`).
- **`get_nodes_by_ids` and friends build their `IN (?, ?, …)` placeholder string in one allocation.** Previous `(1..=ids.len()).map(|i| format!("?{i}")).collect()` allocated one `String` per id and an intermediate `Vec<String>` per call, visible on profiles because `traverse_bfs` invokes `get_nodes_by_ids` once per BFS level. New `build_qmark_placeholders(n)` writes `?, ?, ?, …` into a single pre-sized `String`; libsql binds anonymous markers positionally so behaviour is unchanged. Applied at `get_nodes_by_ids`, `batch_incoming_call_counts`, and `search_nodes_by_exact_name`.

## [4.14.5] - 2026-05-16

### Fixed
- **`tracedecay_inheritance_depth` no longer explodes on cyclic / near-cyclic trait-bound graphs.** The recursive CTE in `get_inheritance_depth` had a depth bound of 50 but no cycle detection, so any cycle in the `extends` graph (common in Rust workspaces where generic trait bounds form indirect cycles) made the CTE traverse the cycle up to the depth limit from every entry point. On polkadot-sdk (959 `extends` edges) the query took >60 s and timed out; smaller workspaces (sotf 89, scirs 90, sonium 5) were fine. Fix tracks visited node IDs in a path column and skips recursion when the next target is already in the path, query completes in 0.55 s on polkadot end-to-end through MCP. Regression test `test_get_inheritance_depth_terminates_on_cycle` constructs a 3-node graph with an A↔B cycle and a C→A edge, then asserts the query returns in <2 s with all three nodes reported at finite, bounded depth.

### Added
- **`scripts/mcp_probe/`. MCP test-matrix harness.** Drives a fresh `tracedecay serve` MCP server over stdio against a configurable set of real repos and exercises every read-only tool with 5 query variants per language, producing a per-tool / per-repo status table that flags tools needing investigation (errors, timeouts, empty results, perf regressions). Same harness doubles as a benchmark, per-call timings are logged, repos serve as a fixed corpus for cross-version perf comparison. Pluggable per-language probe modules under `tools/`; Rust ships included (`tools/rust.py` exercises all 50 MCP tools). `repos.toml` (overridable via `$TRACEDECAY_PROBE_REPOS`) holds the repo set. JSON-RPC ids are strictly matched in `probe.py::McpClient` so a slow call cannot poison subsequent ones; `isolated.py` adds a fresh-server-per-tool retry loop for tools that already showed a real timeout. `build_matrix.py` renders the log to markdown. Used to find and prove this release's `inheritance_depth` cycle bug; same harness verifies the 4.14.4 fixes stay green across the four real repos (sotf, sonium, scirs, polkadot-sdk).

## [4.14.4] - 2026-05-16

### Fixed
- **`tracedecay_doc_coverage` reports public fields, enum variants, constants, statics, type aliases, properties, …** The query previously filtered to `kind IN ('function', 'method', 'class', 'interface', 'trait', 'struct', 'enum', 'module')`, so a Rust file full of `pub` undocumented struct fields reported `total_undocumented: 0` even though `tracedecay_module_api` listed dozens of public symbols on the same file. Kind allow-list expanded to include `field`, `enum_variant`, `const`, `static`, `type_alias`, `property`, `csharp_property`, `record`, `data_class`, `sealed_class`, `object`, `case_class`, `kotlin_object`, `inner_class`, `abstract_method`, `constructor`, `struct_method`, `val`, `var`, `mixin`, `extension`, `union`, `typedef`. Excludes `namespace` and `package`, those are aggregators that almost never carry their own doc and would just drown out actionable items. Single `const` deduplicates the prefix and no-prefix branches. Verified end-to-end on real DBs: `biquad.rs` in sotf went from 0 → 23 undocumented public symbols; polkadot-sdk reports ~51 K with a sensible per-kind breakdown. Regression test `test_get_undocumented_public_symbols_includes_fields_and_variants`.
- **`tracedecay_dead_code` excludes `#[test]`-annotated functions whose name does NOT start with `test`.** The previous filter was name-prefix-only (`name NOT LIKE 'test%'`), so `#[test] fn from_measurement_slope_excludes_lfe()` and similar leaked through. The libtest harness is an implicit caller that never appears as a graph edge, so without this filter most Rust tests with non-`test*` names got misreported as dead. Detection now walks the `annotates` edges and excludes any node whose annotation_usage name is `'test'`, `'…::test'` (covers `tokio::test`, `async_std::test`), `'wasm_bindgen_test'`, or `'…::wasm_bindgen_test'`. The JOIN is constrained to `a.kind = 'annotation_usage'` to avoid accidental matches. Real-DB impact: sotf 1794 → 540 dead functions (-70 %), sonium 778 → 209 (-73 %), scirs 4 839 → 2 469 (-49 %), polkadot-sdk **12 136 → 2 295 (-81 %)**. Manual spot-check on polkadot confirmed every dropped name is unambiguously a `#[test]` function. Regression test `test_find_dead_code_excludes_test_annotated`.
- **`tracedecay_ast_grep_rewrite` surfaces a useful message when `ast-grep` exits non-zero with empty stderr.** ast-grep returns exit 1 with completely silent stdout/stderr when its pattern matches 0 nodes or when the file's language can't be inferred from the extension (`.txt`). The previous error string was `"ast-grep failed: "`, empty trailer, no actionable info. New handler falls back through stderr → stdout → an explicit explanation listing likely causes (pattern matched 0 nodes, language not inferred, invalid pattern), plus the exit code and the file + pattern that failed. Regression test `ast_grep_rewrite_surfaces_useful_error_on_empty_stderr`.
- **`tracedecay_port_status` no longer cross-matches methods that share a name but belong to different parent types.** The match key was `(name.to_lowercase(), kind_compat_group)`, so `Biquad::new` matched `Adaa::new`, `Biquad::process` matched any other `process`, and so on, useless on Rust workspaces where every type has a `new`, `process`, `fmt`, `reset`, etc. Match key now also includes the parent qualifier (stripped of generics. `Biquad<T>` and `Biquad` resolve identically) for kinds that have one (`method`, `field`, `enum_variant`, `struct_method`, `abstract_method`, `constructor`, `csharp_property`, `property`, `val`, `var`); top-level kinds (struct, function, enum, trait) keep name-only matching since their containing context in `qualified_name` is just a file path. Regression tests `port_status_does_not_match_methods_of_different_parents` (Biquad in dir A, Adaa in dir B, must NOT match) and `port_status_matches_methods_with_same_parent_type` (Biquad in both dirs, must match).
- **`tracedecay_branch_diff` returns an empty diff when base == head instead of erroring.** Previous behaviour was `MCP error -32603: base and head are the same branch`, inconsistent with `tracedecay_pr_context` which already handled the same case by returning empty arrays. Same-ref now returns the normal JSON shape with `summary: {added:0, removed:0, changed:0}`, empty `added`/`removed`/`changed` arrays, and a `note` field explaining the equality, so callers can rely on a single response shape. Regression test `branch_diff_returns_empty_when_base_equals_head`.

## [4.14.1] - 2026-05-15

### Fixed
- **`tracedecay_search` always ranks definitions above `use` re-exports.** BM25 was scoring short `pub use crate::operator::LinearOperator;` rows highly enough that five re-exports outranked the actual `pub trait LinearOperator { … }` definition. Sort now uses a coarse `kind_tier` as the primary key (defs tier 0, impl tier 1, values/members tier 2, modules tier 3, `use`/`include`/annotation usage tier 4); BM25 score is secondary within a tier. Added a per-row exact-name match boost (+10) so a trait named exactly `Foo` beats a `Method` whose qualified name happens to contain `Foo`. Regression test `search_ranks_trait_definition_above_use_reexports` constructs a trait plus five `pub use` re-exports across sibling modules and asserts the trait is hit #1.
- **`tracedecay_dead_code` no longer treats `annotates` / `derives_macro` / `contains` edges as "this function is alive" evidence.** Real-world Rust pervasively uses `#[inline]`, `#[derive(Debug)]`, and similar attributes, every annotation_usage node creates an `annotates` edge pointing at the function, which the previous `kind != 'contains'` filter accepted as a live reference. Result on the sonium codebase: 0 dead functions across 5,715. Narrowed the SQL filter to an explicit allowlist of real-use edges: `calls`, `implements`, `extends`, `type_of`, `returns`, `receives`, `uses`. Regression test `dead_code_flags_unreferenced_fn_with_attribute` exercises the `#[inline]` case.
- **`tracedecay_unused_imports` handles grouped imports (`use std::collections::{HashMap, HashSet};`).** The previous parser treated the literal string `{HashMap, HashSet}` as one identifier and never matched it against the file body, so every grouped import was effectively ignored, explaining the user's "0 unused across 3,404 use nodes" report. A new `identifiers_from_use_path` helper splits grouped/aliased/nested forms (`foo::bar`, `foo::bar as baz`, `foo::{a, b as c}`, `foo::{a, nested::b}`, `foo::{self, bar}`), and the handler now reports one entry per truly-unused identifier with an `unused: <identifier>` field. Regression test `unused_imports_handles_grouped_use` verifies the unused half of a grouped use is flagged while the used half is not.
- **`tracedecay_changelog` filters deleted-subtree directory entries.** When an entire subtree was removed in a diff, gix yielded a directory-mode deletion entry whose path was gone from disk by the time the post-hoc `is_dir()` check ran, so directories like `crates/sonium-bem` slipped through as `removed_or_not_indexed`. `git_diff_files` now inspects `entry_mode.is_tree()` on each gix `Change` record (addition/modification/deletion/rewrite) and never pushes a tree entry into the changed-files list. The disk-based `is_dir()` filter is kept as belt-and-suspenders for additions/modifications. Regression test `changelog_filters_deleted_directory_entries` synthesises a `git rm -r crates/` commit and asserts no non-`.rs` paths appear in `changed_files`.
- **`tracedecay_diff_context.modified_symbols` dedupes by node id and dedupes the input `files` array.** Callers that synthesised the file list from upstream tooling (directory walks, multi-source mergers) sometimes passed the same path multiple times. `hmatrix.rs` was reported up to 7× in a row. Added a `modified_seen: HashSet<String>` to guard pushes and an early `files` dedup pass. Regression test `diff_context_dedupes_modified_symbols_on_duplicate_input` passes the same path three times and asserts unique node ids in the output.
- **`tracedecay_pr_context` collapses Cargo.toml into a single `config_summary` entry.** Behaviour was already present; added the regression test `pr_context_collapses_cargo_toml_keys` which synthesises a real git history with a 50-dependency Cargo.toml bump and asserts at most one Cargo.toml entry surfaces (kind = `config_summary`).
- **`tracedecay_circular` SCC disjointness stress test.** Added `circular_emits_disjoint_sccs_under_load`, five 3-file cycles connected by non-cyclic DAG-style tails, to guard against any future SCC implementation drift that might let a file leak into more than one cycle entry.

### Added
- **`tracedecay_port_order` surfaces intra-cycle ordering signals.** Each cycle entry now reports per-symbol `in_cycle_in_degree` and `in_cycle_out_degree`, a file-level `members_in_cycle` breakdown ranked by member count, an explicit `entry_point` (the SCC member with the smallest in-cycle out-degree, leaf-most, the natural starting point), and a `break_point_candidate` (the highest in-cycle in-degree node, the hub whose call sites are the most-effective refactor target). Replaces the previous flat blob of 200+ symbols with no guidance on where to start. Regression test `port_order_provides_intra_cycle_ordering` wires a 4-node SCC with one obvious hub and asserts `break_point_candidate.name == "h"`.

### Changed
- **`tracedecay_ast_grep_rewrite` is conditionally registered.** The tool is only advertised via `tools/list` when the external `ast-grep` binary is on PATH at server-startup time (cached via `OnceLock` so we don't fork on every `tools/list` request). When the binary is missing, models never see a tool that would immediately return "ast-grep is not installed" on first call. `tracedecay::mcp::tools::ast_grep_available()` is now public; tests in `mcp_handler_test::test_tool_definitions_complete` and `mcp_test::test_tool_definitions_count` branch on it so they pass on hosts with or without the binary installed.

## [4.14.0] - 2026-05-15

### Fixed
- **`tracedecay_run_affected_tests` dispatches directly-changed test files.** Previously the handler only walked callers of every node in `changed_paths`. `#[test]` functions are leaves with no callers, so a PR that only touched `tests/foo.rs` returned "no tests cover the changed paths" and skipped running anything. The handler now also dispatches test functions whose file is itself in `changed_paths` (either via `is_test_file` path heuristic or `#[test]` annotation), with the test recorded as covering itself in `covers_source_ids`.
- **`parse_derives_in_attr_block` handles rustfmt's multi-line derive blocks.** The previous line-bounded scanner only matched `#[derive(...)]` when the closing `)` was on the same line, so rustfmt's split form (`#[derive(\n    Debug,\n    Clone,\n)]`) dropped every derive. The parser now joins the attribute-block lines and scans for `#[derive(` ... `)` across the whole region. Two new unit tests (`parses_multiline_derive_attribute`, `parses_multiline_derive_mixed_with_single_line`) cover the split form.
- **`tracedecay_diagnose` normalises absolute and backslash paths.** Cargo emits absolute spans when `--manifest-path` points outside cwd, and Windows cargo emits backslash-separated paths; neither matches the indexed forward-slash, project-relative form. `node_at_location` now calls a new `normalize_lookup_path` helper that (1) replaces `\` with `/`, (2) strips the canonicalised project-root prefix for absolutes, and (3) falls back to a raw prefix strip when canonicalisation fails. A diagnostic spanning either form now maps to the correct node.
- **Resolver kind-compatibility filter now applies to the same-file blocklist branches (bug #11 follow-up).** PR8's filter was wired into the main `try_exact_name_match` / `try_qualified_match` paths but not the two `CROSS_FILE_BLOCKLIST` branches in `try_exact_name_match` and `try_exact_name_match_simple`. Common blocklisted names (`new`, `default`, `clone`, …) could still bind a `Calls` reference to a same-file non-callable, a struct or const sharing the name. Both branches now filter candidates through `kind_compatible` before declaring a same-file match. Regression test `resolver_blocklist_branch_respects_kind_filter` reproduces the case (`struct new` + `caller() { let _ = new(); }`) and asserts callees only include callable kinds.

## [4.13.0] - 2026-05-15

### Fixed
- **Resolver kind-compatibility filter (bug #11)**. `tracedecay_rank --edge-kind implements` (and every downstream tool: `tracedecay_impls`, `tracedecay_type_hierarchy`, `tracedecay_callees`'s trait dispatch, …) was poisoned by the resolver fuzzy-binding `impl Default for X` to whatever local node happened to share the name `Default`. The sonium codebase had a parser `Token` enum with a `Default` variant; 150 manual `impl Default for X` blocks all bound to that one `enum_variant`, swamping the rank tool with junk.
- New `kind_compatible(ref_kind, target_kind)` helper in `src/resolution/resolver.rs` enforces a structural matrix:
  - `Implements` / `Extends` / `DerivesMacro` → must target trait/interface/class/abstract-method/sealed-class/annotation/type-alias kinds
  - `Calls` → must target a callable (function/method/struct-method/constructor/abstract-method/arrow-function/procedure/macro)
  - `Annotates` → must target annotation/decorator kinds
  - `Uses` / `TypeOf` / `Returns` / `Contains` / `Receives` → permissive (any kind)
- Both `try_qualified_match` and `try_exact_name_match` now apply the filter; when filtering shrinks the candidate list, a `resolve_from_filtered` helper picks the same-file candidate first then falls back to the first overall, with confidence reduced to reflect the partial match. This prevents the previous "any-name-wins" behaviour without dropping legitimate resolutions.
- Regression test `implements_refs_dont_resolve_to_enum_variants` constructs the exact sonium-style scenario (`enum Token { Default, Plus }` plus two manual `impl Default for X` blocks) and asserts that `tracedecay_rank --edge-kind implements` does NOT list an `enum_variant` or `field` target. Existing DBs need `tracedecay sync --force` to re-resolve refs under the new constraints.

## [4.12.0] - 2026-05-15

### Added
- **`src/graph/scc.rs`. Tarjan's strongly-connected-components algorithm.** Iterative (no recursion, no stack-blow risk on deep graphs), generic over node-id type, returns components in reverse-topological order matching what port ranking needs. Used by both `tracedecay_circular` and `tracedecay_port_order`. Five unit tests cover DAGs, two-node cycles, three-cycle-plus-tail, self-loops, and reverse-topo emission order.

### Fixed
- **`tracedecay_circular` reports one entry per SCC, not per DFS walk (bug #10)**, the previous implementation emitted every distinct DFS path through a cycle, producing 73 overlapping cycle entries on the sonium codebase that all shared a long common tail. `find_circular_dependencies` now computes SCCs via Tarjan and emits one entry per genuine mutually-recursive group, filtering out trivial single-node components that don't have self-loops. The legacy `dfs_cycle_detect` helper and `_legacy_walk_cycles` shim were removed.
- **`tracedecay_port_order` exposes per-SCC cycle groups (bug #12)**, previously, every unsorted node after Kahn's topological sort was lumped into a single "Mutual dependency, port together" entry, so two disjoint mutually-recursive pairs `(a,b)` and `(c,d)` would render as one mega-cycle and lose all signal. The handler now runs Tarjan on the subgraph of unsorted nodes and emits one cycle entry per non-trivial SCC, with the `files` set of each cycle surfaced so the user has a concrete "break this edge" target. Each entry carries `symbols`, `files`, `size`, and a refined `note`.

## [4.11.0] - 2026-05-15

### Fixed
- **`tracedecay_dependency_depth` no longer follows `implements`/`extends` edges (bug #7)**, the resolver fuzzy-binds `impl Debug for T` and similar across unrelated files, producing chains of spurious file-to-file deps (the report observed a 19-level chain spanning 17 unrelated files terminating in a foreign crate). `build_file_adjacency` now follows only `calls` and `uses` edges. Existing `tracedecay_health` and `tracedecay_circular` callers benefit too, they share the same adjacency builder.
- **`tracedecay_dead_code` no longer reports 0 on `pub`-heavy codebases (bug #8a)**, two fixes: (1) the `NOT EXISTS` subquery now excludes `Contains` edges, which previously masked every node behind its parent's bookkeeping edge; (2) new `include_public: true` argument opts into auditing pub items with no indexed callers, useful for workspace-internal cleanup. Default behaviour (no flag) still excludes pub items as before.
- **`tracedecay_unused_imports` no longer returns 0 on real codebases (bug #8b)**, the previous graph-only check tested `incoming.is_empty()`, but every Use node has at least one Contains edge from its parent, so the predicate never fired. New heuristic reads the source file once (cached per file) and checks whether the imported identifier appears as a whole-word token outside the use statement itself; matches what `cargo`'s own unused-import lint does. `pub use` re-exports, glob imports, and `use self::...` are skipped (intentional aliases / out-of-scope for textual heuristics). Three regression tests cover unused-detection, the dead-code Contains-edge bug, and the new `include_public` opt-in.

### Changed
- **`TraceDecay::find_dead_code` signature**, gained an `include_public: bool` parameter. Existing callers (`tracedecay_health`, internal tests) updated to pass `false` to preserve previous semantics.

## [4.10.0] - 2026-05-15

### Fixed
- **`tracedecay_body` prefers callable kinds over same-named fields (bug #1)**, sonium hit a case where querying `gmres` returned only a struct field literally named `gmres` and missed the obvious `pub fn gmres(...)`. The handler now does an exact-name DB lookup first (via the PR1 suffix-fallback path) so the function isn't buried under BM25 noise, then sorts matches by `body_kind_preference()`: callable (0) > type def (1) > impl (2) > value (3) > field/variant (4) > use (5).
- **`tracedecay_changelog` / `commit_context` / `pr_context` no longer list directories (bug #4)**, gix's `for_each_to_obtain_tree` yields directory-level entries when an entire subtree changes. `git_diff_files` now filters out any path that resolves to a directory on disk, so callers see only file paths.
- **`tracedecay_diff_context.impacted_symbols` dedupes by node id (bug #5)**, diamond dependencies caused the same downstream node to appear 6+ times consecutively. `impacted_seen: HashSet<String>` now guards inserts.
- **`tracedecay_recursion` drops length-1 self-cycles (bug #6)**, single-node cycles are almost always either resolver fuzzy-binding (`self.push()` cross-bound across distinct impls of the same name) or trivial self-recursion. Cycles with `< 2` distinct nodes are now filtered out before being added to the result set.
- **`tracedecay_commit_context` / `tracedecay_pr_context` collapse config-file symbols (bug #3)**. Cargo.toml's 50+ dependency keys used to each enumerate as a separate "modified symbol", blowing past 50K tokens on a real diff. Both handlers now emit a single `{kind: "config_summary", file, config_keys: N}` entry per file with role `config` (`*.toml` / `*.yaml` / `*.json` / `*.ini` / `*.cfg` / `*.lock`).
- **`classify_file_role` no longer flags source files with inline tests as "test" (bug #3 follow-up)**, a `src/foo.rs` with `#[cfg(test)] mod tests` at the bottom keeps role `source`. The "test" bucket is reserved for files that exist purely to host tests (path-based check via `is_test_file`). Three unit tests in `mcp::tools::handlers::git::tests` cover the classification matrix.
- **Rust extractor emits `Extends` edges for supertrait bounds (bug #9)**. `trait Leaf: Middle + Base` now produces unresolved refs with `EdgeKind::Extends` for each bound, so `tracedecay_inheritance_depth`'s recursive CTE walks Rust supertrait chains correctly. Bound extraction handles `type_identifier`, `scoped_type_identifier`, `generic_type`, and `higher_ranked_trait_bound`. Existing DBs need a re-index (`tracedecay sync --force`) to pick up the new edges.

## [4.9.0] - 2026-05-15

### Added
- **`tracedecay_derives` tool**, surfaces the `#[derive(...)]` macros attached to a type plus the trait + method names each one synthesizes. Closes the dead-end-search gap where calls like `.clone()`, `format!("{:?}", x)`, or `serde_json::to_string(&x)` resolve to methods that never appear in the graph (the impl is generated by the proc-macro at compile time). Accepts either `qualified_name` or `node_id`. Well-known derives carry full info (trait path, method list, source crate); unknown / proc-macro derives surface with `well_known: false` and just the derive name.
- **`derive_table` module** (`src/derive_table.rs`), static knowledge of well-known derives (`Debug`, `Clone`, `Copy`, `Default`, `PartialEq`, `Eq`, `PartialOrd`, `Ord`, `Hash`, `Serialize`, `Deserialize`, `Display`, `Error`), each mapped to its canonical trait path and method names. Five unit tests cover known + unknown derives and the `enrich` wrapper.
- **`derives` field on `tracedecay_node` output for type nodes**, when the queried node is a `Struct` / `Enum` / `Union` / `Record` / `CaseClass` / `DataClass` / `PascalRecord`, the response now includes a `derives` array so callers don't need a second roundtrip just to learn what derives are present.
- **`TraceDecay::get_derives_for_node(node_id)`**, public helper that re-reads the node's source-file attribute block and parses `#[derive(...)]` directly. The graph's `DerivesMacro` edges are unreliable: the resolver fuzzy-binds std-trait names like `Debug` to nonsense targets (e.g. a `Debug` enum variant in an unrelated test fixture), and the unique constraint on `(source, target, kind, line)` then collapses multiple derives on the same type onto a single edge. Re-parsing from source costs one `fs::read` per node lookup (cheap at typical Rust source sizes) and recovers the full derive list. Five unit tests in `derive_parse_tests` cover single/multi-block derives, qualified paths, mixed attribute kinds, and dedup.

### Changed
- **Total MCP tools: 59 → 60**. `tracedecay_derives` added.

## [4.8.0] - 2026-05-15

### Added
- **`tracedecay_diagnose` tool**, parses raw `cargo check` / `cargo clippy` / `rustc` stderr into structured diagnostics, then maps each one to the smallest containing graph node and (by default) pre-attaches up to 5 callers. Closes the today-an-agent-hand-parses gap: the response includes severity, optional error code (`E0308`, clippy lint name), message, file/line/column, the owning node (id, kind, qualified_name, span), and the call sites the broken code is reachable from. Diagnostics without a `--> file:line:col` span are dropped, they cannot be located. Accepts a `severity` filter (`error` / `warning` / `all`) and a `max_diagnostics` cap (default 50, hard cap 500).
- **`tracedecay_run_affected_tests` tool**, closes the loop opened by `tracedecay_test_map` / `tracedecay_test_risk`. Given `changed_paths` (or, by default, `git diff --name-only HEAD`), the handler walks the graph to find every test that covers a function/method in those files, then runs `cargo test --no-fail-fast -- <names>` with `kill_on_drop` and a configurable `timeout_secs` (default 300). Parses libtest stdout into JSON `{ test, passed, covers_source_ids[] }` entries plus pass/fail counts and the cargo exit code; trailing stdout/stderr are tailed at 2 KB each so the response stays in budget. `max_tests` defaults to 100 (hard cap 500) so a refactor touching everything doesn't dispatch an unbounded list.
- **`src/diagnose.rs`**, standalone parser module. Five unit tests cover typed errors (`error[E0308]`), clippy-style headers without codes, summary lines without spans (correctly dropped), multi-diagnostic blocks, and ANSI-prefixed lines.
- **`TraceDecay::node_at_location(file, line_1based)`**, public helper that returns the smallest-span node containing a 1-based source location. Used by `tracedecay_diagnose`; converts to the internal 0-based representation transparently.

### Changed
- **Total MCP tools: 57 → 59**. `tracedecay_diagnose` and `tracedecay_run_affected_tests` added.
- **New handler module `src/mcp/tools/handlers/workflow.rs`**, keeps cargo/libtest plumbing out of `graph.rs`, which is for code-graph queries.

## [4.7.0] - 2026-05-15

### Added
- **`tracedecay_impls` tool**, index of `impl Trait for Type` blocks. Accepts optional `trait` and `type` filters (both short and qualified names). With neither, returns every impl in the graph. Surfaces information that was previously buried behind the second-class `Implements` edge: which types satisfy a given trait, which traits a type implements, and the impl blocks themselves with their files and signatures.
- **Trait dispatch resolution on `tracedecay_callees`**, when a callee resolves to a method whose enclosing scope is a trait, the handler walks back via `Implements` edges to surface the concrete impl methods reachable through that trait. New entries are tagged `dispatch_via_trait: true` and carry a `dispatch_from` pointer to the trait method. Pass `resolve_dispatch: false` to opt out and get only direct call edges.
- **`TraceDecay::get_impls(trait, type)`**, public helper backing the new tool.
- **`TraceDecay::get_trait_dispatch_targets(method)`**, public helper that returns every impl-method satisfying a given trait method, used by `handle_callees` to surface dispatch targets.

### Changed
- **Total MCP tools: 56 → 57**. `tracedecay_impls` added.
- **`tracedecay_callees` description and schema** updated to advertise dispatch resolution and the new `resolve_dispatch` argument.

### Fixed
- **`tracedecay_search` ranks definitions above references (PR1 follow-up)**. BM25 alone was placing `use foo` statements ahead of the actual `pub fn foo()` definition because both score similarly when the symbol name matches. `TraceDecay::search` now over-fetches and re-ranks: every `NodeKind` carries an explicit bonus (callable defs +3.0, type defs / proto defs +2.5, impl blocks +2.0, values / macros / enum variants +1.0, members +0.5, neutral 0.0, container modules -1.5, annotation usages -2.0, `use` / `include` -3.0). The match is exhaustive so adding a new `NodeKind` forces a re-tune here. Result: searching for `gmres` returns the function before its imports.
- **`get_nodes_by_qualified_name` falls back to suffix or bare-name match (PR1 follow-up + user feedback)**, strict equality match remains primary. On empty results: queries with `::` retry as `qualified_name LIKE '%::<query>'` (full scan, `LIMIT 50`); queries without `::` retry as `name = ?` using `idx_nodes_name`. Both forms now resolve, e.g. `get_impls`, `TraceDecay::get_impls`, and the full doubled path all return the same row. `tracedecay_signature` and `tracedecay_by_qualified_name` share the lookup so they agree.
- **Rust extractor no longer doubles the file path in `qualified_name`**. `qualified_prefix()` prepended `self.file_path` even though the file root was already pushed onto `node_stack` at extraction start, producing qnames like `src/foo.rs::src/foo.rs::Type::method`. Now iterates the stack only, yielding `src/foo.rs::Type::method`. Existing DBs will keep the old form until re-indexed (`tracedecay sync --force`).
- **`get_impls` batches the trait lookup (PR2 review follow-up)**, previously one `get_node_by_id` per impl block (N+1). Now collects every Implements-edge target then issues a single `get_nodes_by_ids` to populate the trait map.
- **`graph_stale` insertion asserts on non-object results (PR1 review follow-up)**. `handle_tools_call` now `debug_assert!`s that the wrapped tool result is a JSON object before attaching the `graph_stale` field, matching the "crash hard on unknown value" convention so a future handler returning a non-object is caught immediately instead of silently dropping the structured staleness signal.
- **`cost_to_expand` body heuristic documented as Rust-tuned (PR1 review follow-up)**, the `20 tokens/line` rate over-estimates Haskell/Python by ~2-3x; the doc comment now explicitly says so and notes the single-line floor of 20 tokens, since this number is part of the public tool contract.

## [4.6.0] - 2026-05-15

### Added
- **`tracedecay_signature` tool**, signature-only lookup by `qualified_name` or `node_id`. Returns visibility, signature string (generics, params, return type, where clauses), docstring, kind, and async flag for matching nodes. No body content. Replaces most agent `Read` calls when only the public-API surface of a symbol is needed.
- **`graph_stale` field on tool results**, when files referenced by a tool result remain stale after the post-call sync attempt, the JSON-RPC response now carries a top-level `graph_stale: ["path", …]` array plus a machine-parseable `tracedecay_graph_stale: [...]` text marker. The existing human-readable WARNING is preserved. Closes the silent-drift gap where renamed/deleted symbols could return phantom callers/callees without a programmatic signal.
- **`cost_to_expand` annotation on node results**. `tracedecay_node` and `tracedecay_signature` responses now include `cost_to_expand: { body, full_file }` (approximate tokens) so callers can decide whether to set `include_code=true` before re-querying. Body estimate uses ~20 tokens/line; `full_file` uses indexed `files.size / 4`.
- **`tracedecay://schema` MCP resource**, markdown resource documenting the on-disk `.tracedecay/tracedecay.db` schema: tables, columns, indexes, FKs, common query recipes (impl-of-trait, top callers, largest functions), and gotchas (content-hashed IDs, trait dispatch, derive macros). Makes the SQLite escape hatch usable without trial-and-error.
- **`TraceDecay::get_file_size_bytes(path)`**, public helper that returns the indexed byte size of a file (0 when unknown). Backs the `cost_to_expand` full-file estimate.

### Changed
- **Total MCP tools: 55 → 56**. `tracedecay_signature` added; all existing tools unchanged.

### Fixed
- **Clippy: project-wide cleanup to restore `-D warnings`**. 43 pre-existing lib errors and 3 bin errors resolved without behavioral change: module doc comments wrap snake_case tool names in backticks; `bench.rs` uses `write!` instead of `format!(..).push_str`; `extraction_worker.rs` converted to `let…else`; redundant closures in `agents/copilot.rs`, `extraction/haskell_extractor.rs`, `mcp/tools/handlers/memory.rs` replaced with method references; `resolution/resolver.rs` merges identical match arms; `serve.rs` uses `sort_by_key`; `upgrade.rs` uses `is_ok_and`; `main.rs` drops a useless `.into()`.

## [4.5.1] - 2026-05-15

### Added
- **`tracedecay monitor` highlights the last 3 updates**, the most recently active (project, tool) pair renders green, second-to-last orange, third-to-last yellow. Re-firing the same tool moves it to the front rather than duplicating. Cleared on Ctrl+R.
- **Welcome banner on fresh installs**, when `tracedecay` is invoked with no subcommand and the global DB has zero registered projects, print a cyan welcome that explicitly suggests `tracedecay init` before the existing "Create one now?" prompt. Returning users see no change.

### Fixed
- **CI: `clippy::items_after_test_module` denied under Rust 1.95.0**, two test modules from the v4.5.0 work (`gain_tests` in `src/commands.rs`, `gain_format_tests` in `src/display.rs`) were inserted mid-file. Rust 1.95.0 promoted this lint into `clippy::all`, which the project denies project-wide. Both moved to file end.
- **CI: `cargo fmt` drift across 11 files**, accumulated unwrapped one-line `println!` / `match` / struct literals from the v4.5.0 features; re-formatted to match `rustfmt` expectations.

## [4.5.0] - 2026-05-15

### Added
- **Cross-session memory primitives (3 new MCP tools)**. `tracedecay_record_decision`, `tracedecay_record_code_area`, and `tracedecay_session_recall` persist agent decisions and worked-on paths in the per-project DB so they survive across sessions. `session_recall` uses FTS5 for fuzzy retrieval. Backed by two new tables and an FTS mirror added in schema migration v8.
- **`tracedecay gain` CLI for the savings ledger**, every MCP tool call now writes an append-only row to a new `savings_ledger` table in the global DB. `tracedecay gain [--all] [--history] [--range 7d] [--json]` reports tokens saved + dollar estimates (Sonnet input pricing, refreshed daily via LiteLLM).
- **`tracedecay bench` reproducible retrieval benchmark**, runs a fixed query set through `tracedecay_context` and reports retrieval savings vs a full-file baseline (CCE-style methodology). Ships with a 10-query generic default set embedded into the binary (no external file dependency); `--queries <file>` accepts a custom set. Measured **93% mean retrieval savings on tracedecay's own repo** (180K → 3.4K tokens across 10 generic queries).

### Changed
- **Schema bumped from v7 to v8**, adds `memory_decisions`, `memory_code_areas`, and the `memory_decisions_fts` virtual table. Existing user DBs upgrade idempotently via `migrate_v8`; fresh installs use the mirrored DDL in `create_schema`. No breaking changes; existing tools and queries continue to work.
- **`GlobalDb::open()` refactored to delegate to `GlobalDb::open_at(path)`**, enables test isolation via `tempfile::TempDir` without process-wide `HOME` mutation. The public `open()` API is unchanged.
- **Total MCP tools: 52 → 55**, three new memory tools added; all existing tools unchanged.

### Fixed
- **`coverage_discipline` health penalty reduced from 10% to 2% (issue #76)**, annotating genuinely untestable functions with `/// skip-test-coverage` was dropping `quality_signal` despite improving `coverage_pct`, because the penalty had no positive counterbalance (coverage doesn't feed into the composite health score). Max penalty reduced so honest annotation is not punished.

## [4.4.0] - 2026-05-14

### Fixed
- **Rust extractor now detects function calls inside macro invocations (issue #72)**. `assert!(check_count(5))` previously only created a Calls edge to `assert`, missing `check_count`. The extractor now walks into `token_tree` nodes inside macros to find nested call patterns.
- **`test_risk` denominator no longer includes test functions (issue #73)**, functions with `#[test]` annotations and functions inside `::tests::` modules are now excluded from `total_functions` and the coverage percentage denominator.
- **Rust extractor resolves instance method calls (issue #74)**. `instance.method()` now emits an additional unresolved ref with just the method name, allowing the resolver to match it against `impl` method definitions. Previously only associated function calls (`Type::new()`) were resolved.

### Added
- **`/// skip-test-coverage` doc comment convention (issue #75)**, mark genuinely untestable functions to exclude them from `test_risk` coverage calculations. The `skipped` count appears in the summary. A `coverage_discipline` health dimension penalises overuse (up to 10% quality signal reduction).
- **VS Code Insiders support for the Copilot installer (issue #69)**. `tracedecay install --agent copilot` now also configures `Code - Insiders/User/settings.json` alongside the regular VS Code path.
- **Copilot prompt instructions (issue #70)**, the Copilot installer now writes `copilot-instructions.md` with tracedecay MCP tool guidance to VS Code (`User/prompts/`), VS Code Insiders, and Copilot CLI (`~/.copilot/`).

## [4.3.18] - 2026-05-14

### Fixed
- **Inline `#[cfg(test)]` test modules are now recognized as test coverage**. `test_map`, `health`, `test_risk`, `affected`, `impact`, and `commit_context` previously only detected tests by file path patterns (`tests/`, `_test.`, etc.). Functions annotated with `#[test]` inside inline `#[cfg(test)] mod tests { ... }` blocks in source files (226 such functions in tracedecay's own codebase) were invisible to coverage analysis. The Rust extractor now emits `Annotates` edges from `#[cfg(test)]` to modules, and all test-detection handlers query `#[test]` annotations via the graph in addition to checking file paths.
- **`tracedecay serve` resolves the correct project in multi-folder workspaces (issue #66 reopened)**, when multiple projects are registered in the global DB, the `serve` fallback now picks the project closest to cwd (ancestor match first, then descendant match) instead of failing with an ambiguity error. As a last resort, the server peeks at the MCP `initialize` request's `roots` array to discover the workspace folder the client is working in.

## [4.3.17] - 2026-05-14

### Fixed
- **`tracedecay upgrade` no longer breaks Homebrew installs (issue #67)**, previously, self-upgrading a Homebrew-managed install mutated the Cellar directly, leaving Homebrew's recorded keg state inconsistent and causing later `brew upgrade` to fail. `tracedecay upgrade` now detects Homebrew installs and delegates to `brew update && brew upgrade tracedecay`. (PR #68, thanks @lesbass)
- **Exclude globs now match nested directories (issue #64)**, the default `node_modules/**` pattern only excluded top-level `node_modules/`, not nested ones like `projectA/node_modules/`. Changed default to `**/node_modules/**`. Also added `is_excluded_dir()` so bare patterns like `**/dist` correctly prune directories during scanning without requiring a trailing `/**`.
- **VS Code multi-folder workspaces can now start the Copilot MCP server (issue #66)**, the Copilot config used `${workspaceFolder}` which VS Code cannot resolve in multi-folder workspaces. Dropped in favour of the serve command's built-in project discovery, matching every other agent integration.

## [4.3.16] - 2026-05-11

### Fixed
- **Windows CI failure introduced by v4.3.15's zed regression test**. `test_zed_install_preserves_existing_config` seeded `AppData/Roaming/Zed/settings.json` on Windows, but `zed_config_dir` actually uses `.config/zed/settings.json` on every non-macOS platform (Linux *and* Windows). The hand-written `#[cfg(target_os = "windows")]` branch in the test silently diverged from the production helper, so the test wrote the seed to one path and the install wrote to another, backup never appeared at the seeded location and the test failed. The Windows job (Linux passed, since its branch happened to be correct) was the only one to catch the drift.

### Changed
- **`AgentIntegration::primary_config_path(home) -> Option<PathBuf>`**, new trait method that returns the single config file the integration rewrites on install/uninstall. Every agent that goes through `safe_write_json_file` or `write_toml_file` implements it (claude, gemini, cursor, opencode, zed, cline, roo-code, copilot, kilo, antigravity, codex); vibe leaves the default `None` because its TOML config is append-only and has no rewrite path. Regression tests in `tests/agent_test.rs` now call `agent.primary_config_path(home)` instead of duplicating platform-conditional path logic, the production helper is the single source of truth, so a future `zed_config_dir`-style change can't drift between tests and reality. A meta-test (`test_every_tested_agent_advertises_primary_config_path`) walks every integration covered by the install regression suite and asserts the method returns `Some(path)` under the test home, so a new integration added without wiring it up fails fast with a clear message instead of producing a confusing missing-backup panic later.

## [4.3.15] - 2026-05-11

### Fixed
- **Installing the Codex integration no longer wipes `~/.codex/config.toml` (issue #63)**. `load_toml_file` used `contents.parse::<toml::Value>()`, which in the `toml = "1"` crate parses a single TOML *value* rather than a *document*. Any well-formed `config.toml` therefore parsed as an error and silently fell back to an empty table; `install_mcp_server` then serialized that empty-plus-tracedecay table back over the file, erasing every other key the user had set (model, approval_policy, other `[mcp_servers.*]` entries, comments). `load_toml_file` now uses `toml::from_str::<toml::Table>` so real documents round-trip, returns `Result` instead of swallowing errors, and refuses to overwrite when an existing file cannot be parsed (so a typo or partial edit leaves the original intact for the user to fix). `doctor_check_config`, `install_mcp_server`, `uninstall_mcp_server`, and `CodexIntegration::has_tracedecay` were updated to handle the `Result` shape, the doctor now reports parse errors as a failed check, and `has_tracedecay` returns `false` on parse error rather than panicking.

### Changed
- **Every config-file write across all agent integrations now leaves a `.bak` copy first.** Previously only install paths went through `backup_config_file`; uninstall paths and `doctor` auto-repair paths called `std::fs::write` directly, so a corrupted serialization or a bug in the rewrite logic could destroy the user's settings with no recovery. A new shared `backup_and_write_json` helper (in `src/agents/mod.rs`) wraps `backup_config_file` + `safe_write_json_file` with best-effort error handling suited to uninstall flows. Every agent's uninstall path (claude, cursor, copilot, cline, zed, kilo, roo-code, opencode, gemini) now goes through this helper, as do the claude `doctor` auto-repair and local-settings-cleanup paths. The Codex TOML write path (`write_toml_file`) also creates a `.bak` before writing for the same reason. Eight per-agent install-side regression tests plus a cursor uninstall-side regression test were added to `tests/agent_test.rs` to guard the new invariant.

## [4.3.14] - 2026-05-11

### Fixed
- **`tracedecay_body` no longer drops the function's outer closing brace (issue #62)**. `handle_body` returned the source spanning `start_line..end_line`, but stored line fields are tree-sitter rows (0-based) while `extract_lines` was written assuming 1-based inclusive inputs. The mismatch meant `lines[start..end_line]` exclusive, one short, lopping off the trailing `}` (or any language's outer block closer sitting on its own line). Inner braces were unaffected because they were never on the boundary. `extract_lines` now treats inputs as 0-based row indices and slices inclusively, so the returned body is byte-exact usable as an `Edit` tool `old_string`. Regression added in `test_body_returns_full_function_source` (`tests/mcp_handler_test.rs`), verified failing pre-fix with `body: "\nfn format_greeting(name: &str) -> String {\n    format!(\"Hello, {}!\", name)"` (closing `}` missing).

### Changed
- **`tracedecay_body` now exposes `start_line` / `end_line` as 1-based file line numbers**, they were previously the raw 0-based tree-sitter row indices, which read as "off by one" against the line numbers any editor or `Edit`-style tool displays. The values now match what users see when they open the file, so the reported `end_line` is the line containing the function's closing brace. The shift is local to `handle_body`; other handlers still expose `node.start_line` as-is.

## [4.3.13] - 2026-05-10

### Changed
- **Switched to `tree-sitter-grammars/tree-sitter-markdown` (block + inline split parsers)**, the previously-vendored `ikatyang/tree-sitter-markdown` (last updated 2023, GLR-heavy without native frontmatter handling) hung the indexer on otherwise-fine markdown files containing YAML frontmatter. Specifically, the old grammar parsed `---\n…\n---` content as ordinary markdown, where 6/8/10-space-indented YAML lines were simultaneously valid as both deeply-nested list-item continuations and as indented code blocks; tree-sitter's GLR explored all alternatives in parallel, with the surviving-versions count growing exponentially per line. A real-world 18 KB resume.md hung the worker indefinitely; a 4.4 KB minimal reproducer was bisected and is now a regression fixture (`crates/tracedecay-code-extraction/tests/fixtures/markdown_yaml_frontmatter_hang.md`). The new grammar emits an opaque `(minus_metadata)` / `(plus_metadata)` node for frontmatter, so the markdown rules never see the YAML, the same 4.4 KB reproducer parses in ~7 ms, the full 18 KB file in ~16 ms. The markdown extractor was rewritten for the new AST (block parser produces `(atx_heading … heading_content: (inline …))`, headings still become `Module` nodes; the inline parser is run over each `(inline)` byte range via `set_included_ranges` to extract `(inline_link)` for `Uses` edges). All 16 existing markdown extraction tests still pass; 3 new regression tests guard the migration.

### Added
- **Per-file extraction timeout**, every extractor round trip is now wrapped in a watchdog (configurable via `extraction_timeout_secs` in `~/.tracedecay/config.toml`, default 60 s). A file whose extractor doesn't respond in time has its worker subprocess killed via `Child::kill()` and is recorded in `SyncResult.skipped_paths` with reason `"extractor timed out (>Ns)"`. Worker crashes (the existing failure path) are now also recorded with reason `"extractor crashed (...)"` instead of disappearing silently. This bounds the worst case for any future grammar pathology. `tracedecay sync` can no longer hang forever on a single malformed file.

## [4.3.12] - 2026-05-09

### Changed
- **The beta channel is open again**. `tracedecay channel beta` was hard-gated to `"the beta channel is not available at this time"` while the prior 4.5.x beta line was being merged into stable. With v5.0.0-beta.1 published on the prerelease channel, the gate is removed: `switch_channel` now resolves `"beta"` through the same path as `"stable"` and downloads the latest GitHub prerelease. The `unknown channel` error message also lists `beta` as a valid target again.
- **Retired the "beta channel has been merged into stable" nudge** in `main.rs`. Beta users (anyone whose binary version contains `-`) used to see the nudge on every invocation; with the channel reopened the nudge is no longer correct. Beta users now stay on beta until they explicitly run `tracedecay channel stable`.

### Fixed
- **`tracedecay wipe` no longer leaks the global DB into the wipe set when `$HOME` is symlinked**, the home `.tracedecay` skip relied on lexical path equality, so a user whose `$HOME` resolves through a symlink (e.g. macOS `/Users/x` vs the canonical `/private/var/...`) could see `~/.tracedecay` show up as a wipe target if the descendant walk reached it via the canonical chain. The skip now canonicalizes both the home path and every candidate before comparing.

### Changed (carried forward from the prior unreleased section)
- **Descendant walk for `tracedecay wipe` / `tracedecay list` is now iterative with cycle protection**. `find_descendant_tracedecay` used to recurse, which made deep trees a stack-overflow risk and relied entirely on `file_type()` skipping symlinks for cycle safety. It now uses an explicit worklist plus a canonical-path `visited` set, so the walk is bounded even if a directory cycle slips past the symlink filter (e.g. Windows junctions).
- **`tracedecay doctor` purges stale global-DB entries in batched statements**, purging used to issue one `DELETE` per stale row, which meant N serial round-trips against libsql for a stale-store cleanup (the case that prompted this: 216 deletes). A new `GlobalDb::delete_projects(&[String])` issues one `DELETE … WHERE path IN (…)` per chunk of 256, so the same 216-row purge is now one round-trip.
- **`gather_local_projects_from` is now a separately-exported helper**, extracts the pure discovery logic from the cwd-driven `gather_local_projects` wrapper so the ancestor + descendant walk can be unit-tested without mutating the process's working directory. Backed by 7 new tests covering cwd / ancestor-only / descendant-only / ancestor+descendant dedup / `node_modules` skip / canonical home-skip / empty-dir.
- **Cleared `clippy::map_unwrap_or` warning in `display::shuffle_flags`**, the xorshift seed now uses `map_or` instead of `map(...).unwrap_or(...)`. Behavior unchanged.

## [4.3.11] - 2026-05-09

### Added
- **`tracedecay doctor` now reports stale entries in the global DB and offers to purge them**, projects registered in `~/.tracedecay/global.db` whose `.tracedecay/` directory is gone (deleted, moved, or scratch dirs cleaned up by the OS) are listed under the "Global database" section. Up to 10 paths are shown with an "… and N more" tail. When run interactively, the doctor prompts `Purge N stale row(s) from the global DB? [Y/n]`; on confirmation each stale row is deleted via `GlobalDb::delete_project`. When stdin is not a terminal (CI, piped invocation), the stale list is shown as a warning with a hint to re-run interactively.

### Fixed
- **`tracedecay reinstall` now refreshes every detected agent, not just the first one ever installed**. `migrate_installed_agents` previously returned early as soon as `installed_agents` was non-empty. A user who installed agent A and later configured agent B (e.g. installed Copilot first, then Claude) would have only A in the list, so `reinstall` silently skipped B and its tool permissions never got refreshed when new tools shipped. The migration now scans every agent on each call and additively appends any whose tracedecay config exists on disk but is missing from the tracked list. Side effect: a stale `tracedecay install` warning ("N new tracedecay tool(s) not yet permitted") could persist across reinstalls, that no longer happens. The detection logic is also extracted into a pure `detect_missing_installed_agents` helper covered by a regression test that reproduces the original "claude missing when copilot is tracked" scenario.
- **`tracedecay wipe` warning banner now reaches full width**, the colored title row was 49 visual columns while the `═` rules above and below were 64, producing a short red strip floating between long horizontal lines. The title is now centered and padded with red-background spaces, sandwiched between two blank red rows so the warning reads as a single fixed-width block.

## [4.3.10] - 2026-05-09

### Added
- **`tracedecay list` command for inspecting tracked projects**. `list` shows the same projects `wipe` would target (current folder, ancestors, and descendants), with on-disk `.tracedecay/` size and tokens-saved per row, sorted by tokens-saved descending. `tracedecay list --all` (or `-a`) lists every project tracked in `~/.tracedecay/global.db`, marking entries whose `.tracedecay/` directory has been removed as `(stale)`.

### Changed
- **Country flags in `tracedecay status` are now shuffled on every render**, when more flags are tracked than fit on the line, the row used to always show the same prefix and `…` truncate the rest. Each `status` invocation now applies a Fisher-Yates shuffle (xorshift64 seeded from time + PID) before truncation, so a different sample of contributing countries is shown each time.

### Fixed
- **Tool-permission warning now points at `tracedecay reinstall`**, when new tracedecay tools are detected that aren't yet permitted in the agent config, the warning previously said "Run `tracedecay install` to update", which would re-do the full install. The warning now reads "Run `tracedecay reinstall` to update permissions", which is the right command for refreshing permissions on already-installed agents.

## [4.3.9] - 2026-05-09

### Added
- **`tracedecay wipe` command for clearing local DBs**. `wipe` finds every `.tracedecay/tracedecay.db` project in the current folder, all its ancestors, and all its descendants (skipping `node_modules`, `target`, `.git`, `vendor`, `dist`, `build`, `.next`, `.venv`, `__pycache__`, and the user-level `~/.tracedecay/`), then prompts for a `go!` confirmation before removing each `.tracedecay/` directory and its row in the global DB. `tracedecay wipe --all` (or `-a`) instead wipes every project tracked in `~/.tracedecay/global.db` and then deletes the global DB itself, leaving it empty. Both flows display a bordered, blinking warning that lists every target before asking for confirmation.

## [4.3.8] - 2026-05-06

### Added
- **`DISABLE_TRACEDECAY=true` environment variable to opt out per-project (#19)**, when set in the MCP server configuration, the `serve` command exits cleanly without initializing. This lets users selectively disable tracedecay for large projects that consume too much RAM, without removing it from their global agent config.

## [4.3.7] - 2026-05-06

### Fixed
- **Incremental sync no longer aborts on cross-file edge references (#58)**. `insert_edges` now uses a conditional INSERT that silently skips edges whose source or target node does not yet exist in the database. Both incremental sync loops now insert all nodes first and queue edges for a second pass, so cross-file edges within the same sync batch always find their targets. Previously, `INSERT OR IGNORE` did not suppress FK violations, causing the sync to abort with `FOREIGN KEY constraint failed`.

## [4.3.6] - 2026-05-06

### Fixed
- **`upgrade` no longer stops the daemon when release assets aren't ready yet**, the preflight asset check now runs before stopping the daemon, so if CI hasn't finished building the release binaries, the command exits cleanly without disrupting the running MCP server.

## [4.3.5] - 2026-05-06

### Changed
- **Copilot MCP server now passes the workspace folder to `serve`**, both the VS Code (`mcp.servers.tracedecay`) and the Copilot CLI (`mcpServers.tracedecay`) registrations now launch the daemon as `tracedecay serve -p ${workspaceFolder}` instead of plain `tracedecay serve`. This lets the MCP server scope its index to the active workspace automatically without requiring a manual `-p` flag.
- **Copilot agent args validation tightened**, tests for `CopilotIntegration` now verify that `"serve"` is strictly the first argument and that all remaining args are limited to `-p` / `${workspaceFolder}`. This prevents silent regressions where extra or reordered flags could be injected into the MCP server launch command.

### Fixed
- **`serve` now falls back to the global project database when CWD discovery fails (#55)**, when VS Code Copilot (or another host) launches `tracedecay serve` with the working directory set to the user's home folder and `${workspaceFolder}` fails to resolve, the server now checks `~/.tracedecay/global.db` for registered projects. If exactly one project is found, it is used automatically; if multiple are found, they are listed on stderr with guidance to pass `-p <path>`.
- **`insert_at` no longer strips the trailing newline from edited files (#57)**. `str::lines()` discards the final `\n`, so the file was silently rewritten without its POSIX-required trailing newline. The join result now re-appends `\n` when the original file ended with one.
- **Clippy CI failures resolved**, fixed 6 `deny`-level clippy errors across extractors (identical `if`/`else` blocks in clojure, redundant `trim()` before `split_whitespace` in haskell, `map_or` → `is_some_and`, `Iterator::last` → `next_back` in SQL, `too_many_arguments` allow in haskell `emit`).
- **Foreign-key violations during incremental sync now point at the recovery path**, when an extractor produces an edge whose source or target is not in the same file's node set, `tracedecay sync` would die with `failed to insert edge: SQLite failure: FOREIGN KEY constraint failed` and no guidance. Full re-index masks this because bulk load disables FK enforcement, so the top-level error handler now detects this specific failure and suggests `tracedecay sync -f`.
- **Spinner no longer leaks on early exit**, added `Drop` for `Spinner` so when `?` propagates an error mid-sync the worker thread is joined, the line is cleared, and the cursor is restored. Previously the cursor stayed hidden after a failed sync.

## [4.3.4] - 2026-05-02

### Fixed
- **`tracedecay sync` no longer hangs on large monorepos with `node_modules` symlinks**, the directory walker now prunes excluded directories (e.g. `node_modules`, `vendor`, `build`) at the `filter_entry` level before descending into them. Previously, exclusions were only checked per-file after the walker had already entered the directory, so monorepo setups where a package manager creates symlinks inside `node_modules` pointing back into source directories (e.g. `../../api`) could cause the scanner to spin indefinitely. Closes #36.

## [4.3.3] - 2026-05-02

### Added
- **`tracedecay_body`**, new MCP tool that returns the full source body of a symbol by name (function, struct, const, etc.). Collapses search + node lookup + file read into a single call; returns multiple ranked matches when the name is ambiguous.
- **`tracedecay_todos`**, new MCP tool that finds TODO, FIXME, XXX, HACK, WIP, NOTE, and UNIMPLEMENTED markers across the project. Each result includes the marker kind, file, line, the comment text, and the enclosing symbol name. Filterable by marker kind and path prefix.

### Fixed
- **SQL (and 8 other new-language) files no longer panic during sync**. `tracedecay-large-treesitters 0.4.0` is now published to crates.io and `Cargo.toml` references the registry version instead of a local path. Users who built 4.3.2 via `cargo install` received the old 0.3.2 grammar bundle (no SQL), causing a panic per `.sql` file. Closes #53.

### Changed
- **`tracedecay-large-treesitters` dependency pinned to published 0.4.0**, switched from a local path dependency to `"0.4.0"` so `cargo install tracedecay` picks up the full grammar set including SQL, R, Julia, Haskell, OCaml, Clojure, Erlang, Elixir, and F#.

### Internal
- **Grammar completeness test**. `ts_provider::tests::all_extractor_keys_are_registered` verifies every language key an extractor passes to `ts_provider::language()` is present in the bundled grammar table. CI will catch mismatches before a release ships.

## [4.3.2] - 2026-05-01

### Added
- **9 new language extractors. R, SQL, Julia, Haskell, OCaml, Clojure, Erlang, Elixir, F#**, closes the gap between tracedecay and sentrux for functional and data-science languages. Each extractor handles the language's primary top-level constructs and is gated behind its own `lang-*` feature flag, all included in `full`:
  - **R** (`.r`, `.R`), function assignments (`foo <- function(...)`), call sites, roxygen2 docstrings. Requires `tracedecay-large-treesitters` ≥ 0.4.0.
  - **SQL** (`.sql`). `CREATE TABLE`, `CREATE VIEW`, `CREATE FUNCTION`, `CREATE PROCEDURE` via `tree-sitter-sequel`.
  - **Julia** (`.jl`). `function`, `macro`, `struct`, `abstract_definition`, `module` definitions; import/using nodes.
  - **Haskell** (`.hs`, `.lhs`). `function`/`bind` declarations, `data_type`/`newtype`, `class`, `instance`, `import` nodes.
  - **OCaml** (`.ml`, `.mli`), top-level `let_binding` (function vs const), `type_definition`, `module_definition`, `class_definition`, `open` nodes.
  - **Clojure** (`.clj`, `.cljs`, `.cljc`). `defn`/`defmacro`, `ns`, `def`/`defonce`, `defprotocol`/`defrecord`/`deftype` via `list_lit` dispatch on the first symbol.
  - **Erlang** (`.erl`, `.hrl`). `fun_decl` with arity-qualified names (`foo/2`), `-module` attribute, `-type`/`-opaque` declarations.
  - **Elixir** (`.ex`, `.exs`). `def`/`defp`, `defmodule`, `defmacro`/`defmacrop`, `defstruct` via `call`-node dispatch on the function head.
  - **F#** (`.fs`, `.fsi`, `.fsx`). `function_or_value_defn`, `type_definition`, `module_defn`, `namespace`, `open_decl` nodes.
- **Complexity configs for all 9 new languages**. `R_COMPLEXITY`, `SQL_COMPLEXITY`, `JULIA_COMPLEXITY`, `HASKELL_COMPLEXITY`, `OCAML_COMPLEXITY`, `CLOJURE_COMPLEXITY`, `ERLANG_COMPLEXITY`, `ELIXIR_COMPLEXITY`, `FSHARP_COMPLEXITY` added to `src/extraction/complexity.rs`.
- **`tracedecay-large-treesitters` 0.4.0**, bundles the 9 new tree-sitter grammars: `tree-sitter-r`, `tree-sitter-sequel`, `tree-sitter-julia`, `tree-sitter-haskell`, `tree-sitter-ocaml`, `tree-sitter-clojure-orchard`, `tree-sitter-erlang`, `tree-sitter-elixir`, `tree-sitter-fsharp`.

### Fixed
- **`tracedecay monitor` displayed temp directories as projects**. MCP clients that create per-request temp directories (names matching `.tmp…`) were appearing as project entries in the monitor. These are now filtered out at render time; the TOTAL line reflects only real projects.

### Changed
- **`tracedecay monitor` now supports scrolling**. Up/Down arrows scroll one line at a time; PageUp/PageDown scroll one screen. Scroll offset is clamped to the available content and resets to zero on Ctrl+R. Footer hint updated accordingly.

## [4.3.1] - 2026-05-01

### Fixed
- **`tracedecay_str_replace`, `tracedecay_multi_str_replace`, and `tracedecay_insert_at` silently mutated files for unsupported types (issue #51)**, all three tools write the file to disk and then call `reindex_file` to update the graph. For file types without a registered extractor (e.g. `.css`, `.html`), `reindex_file` returned `Err("unsupported file type: …")`; the `?` propagated that error to the caller, which reported tool failure, but the write had already been committed. The fix changes `reindex_file` to return `Ok(())` early when no extractor is found, so edits to unsupported file types succeed and the graph simply skips reindexing for those files.

### Changed
- **Sync duration is now tracked and displayed**. `GraphStats` gains a `last_sync_duration_ms` field persisted to the metadata store. All three sync paths (full index, `sync_single_files`, `sync_with_progress_verbose`) write this value. The status table's sync row now shows the duration inline: `Last sync 2m ago (1.2s)  Full sync 1d ago`. Duration is omitted when the value is unknown (existing databases before this change).

## [4.3.0] - 2026-04-30

### Added
- **Subprocess-isolated extraction**, every file is now parsed inside a short-lived worker process rather than in the sync process itself. If a tree-sitter grammar segfaults, calls `abort()`, or otherwise terminates by a path Rust cannot intercept, only the worker dies; the pool respawns it, the offending file is logged and skipped, and sync continues. This is a stronger guarantee than the v4.2.1 `catch_unwind` defense, which could only catch Rust panics.
  - The worker is exposed via a hidden subcommand (`tracedecay extract-worker`) that authenticates against the parent through a 256-bit per-spawn token: required as both an env var and as the first 32 bytes on stdin. A user invoking the binary directly hits the missing-env check and exits non-zero. The subcommand is also hidden from `--help`.
  - When `current_exe()` does not point at a real `tracedecay` binary (e.g. under `cargo test`, where the test harness is the running binary), extraction transparently falls back to the in-process path. Tests therefore continue to exercise extractors directly without needing to spawn subprocesses.
  - Defaults to `available_parallelism()` workers; opt out via `TRACEDECAY_DISABLE_SUBPROCESS=1` if needed.

### Changed
- Single-file extraction (used by the `tracedecay_str_replace`, `tracedecay_insert_at`, etc. edit tools) still runs in-process, the subprocess overhead is unjustified for one-shot operations and these tools are interactive enough that an extractor crash is immediately visible.

## [4.2.1] - 2026-04-30

### Fixed
- **Sync no longer aborts when a tree-sitter grammar hits an internal assertion (issue #49)**, the vendored `tree-sitter-markdown` C++ scanner contains `assert()` calls that, on certain autolink constructs, called `abort()` and killed the entire `tracedecay sync` process (core-dumped on Linux). Two layers of defense:
  - Added `.cargo/config.toml` with `CFLAGS=-DNDEBUG` and `CXXFLAGS=-DNDEBUG`. `cc-rs` reads these env vars when compiling vendored grammars in `tracedecay-large-treesitters`'s build script, disabling C/C++ assertions in release builds. A failed assertion now degrades to a malformed parse tree (which the extractor handles gracefully) instead of `SIGABRT`.
  - Added a `safe_extract` helper that wraps every `extractor.extract()` call site with `std::panic::catch_unwind`. A Rust panic from any extractor (malformed input, future bugs) now logs the file path and skips it instead of bringing down the whole sync.
- See issue #50 for the broader follow-up: migrating to pure-Rust generated parsers via the `--rust` fork of tree-sitter to eliminate this class of failure entirely.

## [4.2.0] - 2026-04-30

### Added
- **Health & structural analysis tools**, seven new MCP tools that expose quality insights from the existing code graph:
  - `tracedecay_health`, composite quality signal (0–10000) from five independent dimensions: acyclicity, depth, equality, redundancy, and modularity. Uses geometric mean so no single dimension can be gamed. Supports `details: true` for per-dimension breakdown.
  - `tracedecay_gini`. Gini inequality coefficient for any metric (complexity, lines, fan_in, fan_out, members) across files or symbols. Identifies god files and uneven complexity distribution with interpretive labels and ranked outliers.
  - `tracedecay_dependency_depth`, longest file-level dependency chains (Lakos levelization). Shows transitive fragility that direct coupling metrics miss, with full chain reconstruction after cycle-breaking via Tarjan's SCC.
  - `tracedecay_dsm`. Design Structure Matrix in three output formats: `stats` (density, cluster count), `clusters` (per-directory edge analysis), and `matrix` (NxN grid with short filenames). Reveals hidden coupling patterns and layering violations.
  - `tracedecay_test_risk`, risk-weighted test gap analysis combining complexity, fan-in, test coverage, and git churn (90-day window) into a single score. Answers "where should the next test go?" with `include_tested` option for finding weak-test candidates.
  - `tracedecay_session_start`, saves current health metrics as a JSON baseline for later comparison. Call before starting an AI coding session.
  - `tracedecay_session_end`, re-computes health and diffs against the session baseline. Reports per-dimension deltas with improved/degraded/unchanged labels, overall pass/fail, and cleans up the baseline file.
- **Git churn integration**, new `src/graph/git.rs` module shells out to `git log` at runtime to compute per-file commit frequency. Used by `tracedecay_test_risk` as a risk multiplier (log2-scaled) without persisting any data to the tracedecay DB.
- **File-level DAG builder**, new `build_file_adjacency` method on `GraphQueryManager` constructs a directed file dependency graph from the existing edge data in a single SQL query. Shared foundation for health, depth, DSM, and modularity computations.

## [4.1.8] - 2026-04-30

### Added
- **`include` config glob**, new `include` field in `.tracedecay/config.json` lets users whitelist hidden (dot-prefixed) paths for indexing. By default, all dot-directories are skipped during sync; paths matching an `include` glob (e.g. `[".github/**"]`) are now walked and indexed. The `exclude` list still applies after inclusion, so `.git/**` and `.tracedecay/**` remain filtered even with broad include patterns.
- **Markdown extraction**, tree-sitter based markdown parser that extracts headers as `Module` nodes with hierarchical `Contains` edges, and code links as `Uses` edges for cross-reference tracking (PR #47)

## [4.1.7] - 2026-04-29

### Fixed
- **Nested `.gitignore` files were silently ignored**. `git_ignore(true)` in the `ignore` crate relies on git repository detection (walking up to find `.git`) to build the gitignore rule stack. When the walk root was outside a git repo, or in a subdirectory that the crate couldn't trace back to a `.git`, rules in nested `.gitignore` files were never applied. Added `add_custom_ignore_filename(".gitignore")` to the `WalkBuilder`, which makes the crate read every `.gitignore` it encounters as a standalone ignore source regardless of git repo presence. Five regression tests cover: subdirectory exclusion, scope isolation, negation overrides, deep descendant exclusion, and a direct `ignore`-crate sanity check.

## [4.1.6] - 2026-04-29

### Fixed
- **`logging/setLevel` returned MethodNotFound on every session start**, the server correctly advertised the `logging` capability in its `initialize` response (required for the `notifications/message` version-warning feature), but had no handler for the `logging/setLevel` request that MCP clients send immediately after. Every session produced a `-32601` error in the client log. The handler now returns an empty success as required by the MCP spec (RFC 5424 log-level filtering is advisory; the server continues to emit notifications at its own discretion).
- **`java_extraction` panic on empty Javadoc**, parsing a Java file containing a docstring with no content caused a panic (fixes #44).

## [4.1.5] - 2026-04-29

### Added
- **Edit primitives for code modification**, four new MCP tools enable Claude and friends to edit files without regex or shell quoting hazards (PR #43 by @pierreaubert):
  - `tracedecay_str_replace`, replaces a unique `old_str` with `new_str`; fails if 0 or >1 matches, protecting against multi-edit bugs
  - `tracedecay_multi_str_replace`, applies N `(old, new)` replacements atomically; all-or-nothing transaction
  - `tracedecay_insert_at`, inserts content before or after a unique anchor string or line number
  - `tracedecay_ast_grep_rewrite`, structural code rewrite via ast-grep CLI (`--rewrite` mode)
- **Auto re-indexing**, all four edit tools automatically re-index the modified file in the code graph after writing, keeping the graph in sync without manual steps (PR #43 by @pierreaubert)

### Performance
- **Fixed N+1 query patterns in graph traversal**. `traverse_bfs`, `traverse_dfs`, `get_callers`, `get_callees`, `get_file_dependencies`, `get_file_dependents`, and `find_dead_code` were each making a separate database query per node, causing excessive CPU usage on large codebases. All methods now batch-fetch nodes using a single `WHERE id IN (...)` query, reducing database roundtrips from O(N) to O(1). (PR #40 by @pierreaubert)

### Fixed
- **`find_dead_code` hit SQLite variable limit on large codebases**, the query used `IN (?, ?, …)` binds which SQLite caps at 999 variables; replaced with `NOT EXISTS (SELECT 1 FROM edges WHERE …)` to avoid the limit entirely. (PR #43 by @pierreaubert)
- **`tracedecay_test_map` failed to resolve cross-crate qualified calls**, when a reference contained `::` (e.g. `crate_name::func`), a failed qualified-name match returned `None` without falling back to a simple-name lookup, breaking test coverage queries for integration tests that call across crate boundaries. Fixed by removing the early return and adding a simple-name fallback that strips the qualifier before matching. (PR #43 by @pierreaubert)
- **Sync frequency reduced and stale-warning auto-sync added**, sync interval dropped from its previous default to 2 s (configurable); the MCP server now automatically triggers a live sync when an agent receives a stale-graph warning, avoiding a manual `tracedecay sync` round-trip. (PR #43 by @pierreaubert)
- **`TOOL_NAMES` and `EXPECTED_TOOL_PERMS` were static**. `doctor` and `install` would not detect or register newly-introduced MCP tools. Both lists are now built dynamically so adding a tool automatically propagates to health checks and permission installation. (PR #43 by @pierreaubert)
- **`tracedecay monitor` now groups output per project then per tool**, previously all tool calls were listed in a flat stream; entries are now grouped by project path first, then by tool name, making it easier to see which project is driving activity. (PR #43 by @pierreaubert)

## [4.1.4] - 2026-04-25

### Fixed
- **`tracedecay monitor` panicked on macOS/Linux with "Cannot start a runtime from within a runtime" (issue #39)**, the previous fix for the Windows panic kept a Unix-only branch that built a new `tokio::runtime` and called `block_on` from inside `#[tokio::main]`, which panics on every platform, not just Windows. `refresh_cost_cache` now uses `block_in_place + Handle::current().block_on` unconditionally, since `monitor::run()` is always invoked from the existing multi-threaded runtime.

## [4.1.3] - 2026-04-24

### Fixed
- **Backslashed Windows hook paths never self-healed (issue #38)**, the v4.0.2 fix for #20 normalized `which_tracedecay()` output but could not rewrite existing settings. `install_single_hook` is idempotent by presence, so when a tracedecay hook already existed with a backslashed path, the silent backfill in `check_install_stale` left it untouched. The backfill only scanned `~/.claude/settings.json`, project-level `.claude/settings.json` and `.claude/settings.local.json` were never touched, so opening a previously-configured project could still trigger `bash: C:Usersalkamscoopappstracedecaycurrenttracedecay.exe: command not found`. Fixed with a new `normalize_hook_command_paths` pass that rewrites any backslash-containing tracedecay hook command to forward slashes, and by extending the backfill to the current project's `.claude` directory.

## [4.1.2] - 2026-04-22

### Added
- **Mistral Vibe agent integration**. `tracedecay install --agent vibe` registers the tracedecay MCP server in Vibe's `~/.vibe/config.toml` as a `[[mcp_servers]]` stdio entry, and appends prompt rules to `~/.vibe/prompts/cli.md`. Supports install, uninstall, and healthcheck. Respects the `VIBE_HOME` environment variable. Closes #37.

## [4.1.1] - 2026-04-22

### Added
- **`tracedecay sync --verbose` (`-v`)**, prints per-phase diagnostic lines during sync to help diagnose slow or stuck syncs on large repos. Shows file counts, change breakdowns, and timings for each phase (scan, stat-check, hash, content check, index, resolve, DB write). Also works with `--force` full re-index. Addresses #36.

## [4.1.0] - 2026-04-20

### Added
- **Walk-up project discovery**. `tracedecay serve`, `tracedecay sync`, and `tracedecay status` now walk up the directory tree to find the nearest `.tracedecay/` database when no `--path` is given. This means you can launch an AI agent from a subdirectory of your project and tracedecay will find the index automatically, similar to how git finds `.git/`. `tracedecay init` is unchanged and always creates a new project at the target directory.
- **Subdirectory scope filtering**, when the MCP server is started from a subdirectory, listing and discovery tools (`tracedecay_files`, `tracedecay_search`, `tracedecay_context`, `tracedecay_dead_code`, `tracedecay_rank`, `tracedecay_largest`, `tracedecay_coupling`, `tracedecay_complexity`, `tracedecay_doc_coverage`, `tracedecay_god_class`, `tracedecay_unused_imports`, `tracedecay_hotspots`, and others) automatically scope results to that subdirectory. Graph traversal tools (`tracedecay_callers`, `tracedecay_callees`, `tracedecay_impact`, `tracedecay_affected`, `tracedecay_type_hierarchy`) remain unscoped so cross-directory relationships are preserved. The user can always override the scope by providing an explicit `path` parameter. `tracedecay_status` reports the active scope prefix when one is in effect.

## [4.0.7] - 2026-04-18

### Fixed
- **Symlinked source directories were not indexed**, both the plain `walkdir` and `.gitignore`-aware `ignore::WalkBuilder` file discovery paths now follow symlinks (`follow_links(true)`), so projects that expose source code through symlinked directories are fully indexed. (PR #34 by @lesbass)

## [4.0.6] - 2026-04-18

### Added
- **GLSL language support**, new tree-sitter-based extractor for OpenGL shading language files (`.glsl`, `.vert`, `.frag`, `.geom`, `.comp`, `.tesc`, `.tese`). Extracts functions, structs with fields, uniform/in/out/varying declarations, preprocessor defines, call sites, and complexity metrics. Requires `tracedecay-large-treesitters` 0.3.0. Feature-gated as `lang-glsl` in the Full tier. Closes #35.

### Fixed
- **`tracedecay upgrade` fails on Homebrew installs**. `self_replace` failed with `ENOENT` on Homebrew symlinks because it resolved relative symlink targets from CWD instead of the symlink's parent. Now dispatches to install-method-aware replacement: Homebrew bypasses `self_replace` and atomically replaces the binary at the canonical Cellar path, renames the version directory, and updates the symlink + `INSTALL_RECEIPT.json` so `brew` reports the correct version. Scoop updates the version directory, junction, and `manifest.json`. Other symlinked installs get a canonicalization fallback. Supersedes PR #33.

## [4.0.5] - 2026-04-17

### Changed
- **Separate `tracedecay init` from `tracedecay sync`**, previously, `tracedecay sync` silently created a new database if none existed. This was a problem because the global git post-commit hook runs `tracedecay sync` in every repo after each commit, causing phantom `.tracedecay/` databases to appear in projects that never opted in. Now `tracedecay init` handles first-time project setup (creates DB + full index) and errors if already initialized, while `tracedecay sync` only performs incremental updates and errors if the project was never initialized. The git hook (`tracedecay sync >/dev/null 2>&1 &`) now safely exits with an error in non-enrolled repos, no database created. All agent setup messages and documentation updated to reference `tracedecay init` for first-time use.

## [4.0.4] - 2026-04-17

### Added
- **Google Antigravity support**, new `tracedecay install --agent antigravity` registers the MCP server in `~/.gemini/antigravity/mcp_config.json`. Includes install, uninstall, healthcheck, and auto-detection. Closes #24.
- **Kilo CLI support**, new `tracedecay install --agent kilo` registers the MCP server in `~/.config/kilo/kilo.jsonc` using Kilo's `mcp` key with `type: "local"` format. Includes install, uninstall, healthcheck, and auto-detection. Closes #31.

### Changed
- **Simpler install prompts**. `tracedecay install` now asks a Y/n question per detected agent instead of showing a multi-select dialog box. Prints a +/- summary of changes at the end. Removed `dialoguer` dependency.
- **No-op upgrade is no longer an error**. `tracedecay upgrade` when already on the latest version now exits successfully instead of printing a misleading error. Same for `tracedecay channel` when already on the requested channel. (PR #30 by @lesbass)

### Fixed
- **Default branch detection wrote `"HEAD"` instead of actual branch name**. `detect_default_branch()` used `reference.name()` on the `refs/remotes/origin/HEAD` symbolic ref, which returns the ref's own name. Now resolves through `reference.follow()` to get the target (e.g. `refs/remotes/origin/master`), then strips the prefix correctly. (PR #26 by @LucioPg)
- **Branch detection in git worktrees**. `current_branch()` read `.git/HEAD` directly as a plain file, which fails in git worktrees where `.git` is a pointer file (not a directory). Fixed with a two-tier approach: `gix::open()` first, then `git symbolic-ref -q HEAD` subprocess fallback. (PR #28 by @LucioPg)
- **Windows monitor nested runtime panic**. `tracedecay monitor` cost cache refresh panicked on Windows due to nested tokio runtimes. Now uses `block_in_place` + `Handle::current()` on Windows. (PR #29 by @LucioPg)
- **Clippy clean**, resolved all clippy errors across the codebase; CI clippy step now passes.

## [4.0.3] - 2026-04-16

### Fixed
- **Windows daemon nested runtime panic**. `tracedecay daemon` panicked on Windows because `daemon-kit` runs the closure inline (no fork), creating a nested tokio runtime. Now uses `block_in_place` + `Handle::current()` on Windows while keeping `Runtime::new()` on Unix where the forked child genuinely has no runtime.

## [4.0.2] - 2026-04-14

### Added
- **Token cost observability**, new `tracedecay cost` command parses Claude Code session transcripts (`~/.claude/projects/**/*.jsonl`), classifies each API turn into 13 task categories (coding, debugging, exploration, ...), and computes dollar cost per model. Supports `--by-model`, `--by-task`, `--export json|csv`, and time ranges (`today`, `7d`, `30d`, `all`). Model pricing is refreshed from LiteLLM every 24 hours and cached at `~/.tracedecay/pricing.json`. Cost data is stored in the existing `~/.tracedecay/global.db`. The `tracedecay status` header now shows today's cost, 7-day cost, and efficiency ratio. The `tracedecay monitor` TUI includes a cost panel. The `hook_stop` handler prints a session cost receipt. Task classification adapted from [AgentSeal/codeburn](https://github.com/AgentSeal/codeburn).
- **`tracedecay status --details`**, the node-kind breakdown table is now opt-in via the `--details` flag. Default status output is more compact.
- **Per-file diversity caps**. `tracedecay_context` now limits how many symbols from a single file appear in results (default: `max_nodes/3`, minimum 3), preventing one large file from dominating context output. Configurable via the new `max_per_file` parameter.
- **Exact name match supplementing**, context search now supplements FTS5 results with exact case-insensitive name lookups, so perfect symbol name matches are never buried by BM25 noise.
- **Stem variant search expansion**, search terms are expanded with suffix-based stem variants (e.g. "authenticate" also finds "authentication", "authenticator") via 13 derivational suffix rules, improving recall for conceptual queries.
- **Co-occurrence boosting**, when a query has multiple terms, symbols where 2+ terms co-locate in name, qualified name, or file path get a multiplicative score boost, improving precision on multi-word searches.
- **Edge recovery after node trimming**, when BFS subgraph expansion trims nodes to fit `max_nodes`, edges are now filtered to retain only those connecting surviving nodes, keeping the returned subgraph consistent.
- **Adaptive SQLite pragmas**. `cache_size` and `mmap_size` now scale to the DB file size instead of using fixed 64 MB / 256 MB values. Small projects (5 MB DB) drop from ~320 MB baseline to ~12 MB; large projects keep the same performance.
- **`tracedecay reinstall` command**, re-runs install for all already-configured agents, refreshing MCP server registration, hooks, permissions, and prompt rules without the interactive picker.

### Removed
- **Graph visualizer**. `tracedecay visualize` command, `src/visualizer.rs`, and the embedded HTML file have been removed. The upstream CodeGraph project also removed its visualizer in the same period.

### Fixed
- **Windows path separators in hooks and MCP config**. `which_tracedecay()` now normalizes backslash paths to forward slashes, fixing broken hook command execution on Windows (e.g. Scoop installs). Existing settings with backslash paths are also normalized when read back.

## [4.0.0] - 2026-04-13

### Added
- **Multi-branch indexing**, opt-in per-branch databases so switching branches never gives stale results. `tracedecay branch add` tracks a branch by copying the nearest ancestor DB and syncing only changed files. `tracedecay branch list`, `tracedecay branch remove`, `tracedecay branch removeall`, and `tracedecay branch gc` manage tracked branches.
- **`tracedecay branch removeall`**, remove all tracked branches except the default in one command, deleting their DB files.
- **`tracedecay_branch_search`** MCP tool, search symbols in another branch's code graph without switching your checkout.
- **`tracedecay_branch_diff`** MCP tool, compare code graphs between two branches: shows symbols added, removed, and changed (signature differs). Supports file and kind filters.
- **`tracedecay_branch_list`** MCP tool and **`tracedecay://branches`** MCP resource, list tracked branches with DB sizes, parent branch, sync times.
- **Branch fallback warnings**, when the MCP server serves from an ancestor branch DB (current branch not tracked), every tool response warns to `tracedecay branch add`.
- **`keywords` parameter for `tracedecay_context`**, agent-driven synonym expansion. Pass extra search terms (e.g. `["login", "session", "token"]` for "authentication") and the context builder searches each keyword independently, bridging conceptual queries to lexically-unrelated symbol names without embedding models.
- **`tracedecay monitor` CLI command**, global live TUI showing MCP tool calls from all projects in real time via a shared memory-mapped ring buffer at `~/.tracedecay/monitor.mmap`. Entries show `prefix - project - tool_name` so multiple tool suites and projects are distinguishable. Uses `memmap2` with file locking for concurrent writer safety.
- **`path` filter on 7 analytics MCP tools**. `tracedecay_god_class`, `tracedecay_largest`, `tracedecay_complexity`, `tracedecay_rank`, `tracedecay_coupling`, `tracedecay_inheritance_depth`, and `tracedecay_recursion` now accept an optional `path` parameter to scope results to a directory (e.g. `"path": "src/main/java"`), preventing large languages from dominating global rankings.
- **Right-click context menu in graph visualizer**, callers, callees, call graph, and impact actions on node right-click.
- **Type annotation references**. TypeScript, Java, and Kotlin type annotation references now tracked as edges in the graph.
- **Graph visualizer**, interactive Cytoscape.js-based code graph visualization served via `tracedecay visualize`.
- **Daemon version mismatch detection**. `tracedecay daemon --status` warns when the daemon version differs from the CLI with a corrective restart command.
- **Parent branch in status output**. `tracedecay status` and `tracedecay_status` now show which branch a tracked branch was seeded from.

### Removed
- **Vector/embedding module**, removed `src/vectors/`, `enable_embeddings` config field, and `Vector` error variant. The `keywords` parameter on `tracedecay_context` replaces the need for local embedding models. The `vectors` DB table is retained (empty, harmless) to avoid migration issues.

### Changed
- **Monitor is now global**, moved from per-project (`<project>/.tracedecay/monitor.mmap`) to machine-level (`~/.tracedecay/monitor.mmap`). `tracedecay monitor` no longer takes a `--path` flag.
- Quality improvements to resolution, search, and traversal.
- Tool count increased from 34 to 37.

### Dependencies
- Added `memmap2`, `crossterm`, `fs2` for the monitor feature.

## [3.5.1] - 2026-04-13

### Fixed
- **Doctor validates hook subcommands**. `tracedecay doctor` now checks that each hook event uses the correct tracedecay subcommand (e.g. `hook-prompt-submit` for `UserPromptSubmit`, not an invalid or mismatched command).
- **Doctor auto-repairs broken hooks**, when a hook has a wrong subcommand or is missing entirely, `tracedecay doctor` replaces it with the correct command automatically.

### Added
- **18 unit tests for Claude hook lifecycle**, install, uninstall, doctor detection, and doctor auto-repair for all three hook events.

## [3.5.0] - 2026-04-13

### Added
- **Per-call token savings reported inline**, every MCP tool response now appends a `tracedecay_metrics: before=N after=M` line showing how many raw-file tokens were avoided.
- **`UserPromptSubmit` and `Stop` hooks**. `tracedecay install` now registers three hooks (PreToolUse, UserPromptSubmit, Stop) instead of just PreToolUse. Existing installs are silently backfilled on startup.
- **`tracedecay current-counter` / `reset-counter` commands**, expose and reset a per-project local token counter, separate from the lifetime total.
- **Respect global gitignore** for `.tracedecay` warning.

### Changed
- **Hook install/uninstall generalized**. `install_hook` and `uninstall_hook` now iterate over all three hook events.
- **Sync uses mtime/size pre-filter**, skips hashing unchanged files, only reads files whose mtime or size changed since last sync.
- **Dependency upgrades**, dialoguer 0.11→0.12, notify 7→8, sha2 0.10→0.11, zip 6→8, windows-sys 0.59→0.61.

## [3.4.6] - 2026-04-07

### Fixed
- **SQLite FTS corruption from interrupted sync**, handle UTF-16 encoded files, report unreadable files during sync.

## [3.4.5] - 2026-04-07

### Added
- **`--version` / `-V` flag** to CLI.

### Fixed
- Replace `self_update` crate with direct `ureq`+`tar`+`self_replace` implementation for more reliable upgrades.

## [3.4.4] - 2026-04-07

### Fixed
- Fix `tracedecay upgrade` ENOENT error on Homebrew symlink installs.

## [3.4.3] - 2026-04-07

### Fixed
- Handle UTF-16 encoded files and report unreadable files during sync.

## [3.4.2] - 2026-04-07

### Added
- **`tracedecay channel` command**, show or switch the update channel (stable/beta).

### Fixed
- Cross-workflow Homebrew/Scoop failures on wrong release type.
- Better upgrade error messages when CI is still building.

## [3.4.1] - 2026-04-07

### Fixed
- Beta Homebrew bottle 404, fix bottle archive naming.
- Update notices now suggest `tracedecay upgrade` instead of platform-specific commands.

## [3.4.0] - 2026-04-07

### Added
- **`tracedecay upgrade` command**, self-update the binary directly from GitHub releases. Detects the current channel, downloads the correct platform-specific archive, and replaces the running binary.
- **Annotation/attribute extraction for 7 languages**. Rust, Swift, Dart, Scala, PHP, C++, and VB.NET. All create `AnnotationUsage` nodes with `Annotates` edges. Brings annotation support to 12 of 31 languages.
- **McpTransport trait**, zero-cost abstraction for MCP server I/O, enabling in-memory test transports.
- **370+ new tests**, line coverage 71% → 84%.

## [3.3.3] - 2026-04-05

### Added
- `tracedecay sync --doctor` lists added/modified/removed files.

## [3.3.2] - 2026-04-05

### Fixed
- **Windows build failure blocking Homebrew/Scoop updates**. `SHELLEXECUTEINFOW` in `windows-sys` 0.59 requires the `Win32_System_Registry` feature flag, which was missing. This caused Windows CI builds to fail since v3.2.0, and because the release workflow used `fail-fast: true`, the failure cascaded to skip the Homebrew tap and Scoop bucket update jobs entirely. Users on Homebrew were stuck on v3.1.0. ([#12](https://github.com/ScriptedAlchemy/tracedecay/issues/12))
- **`HANDLE` type mismatch on Windows**. `windows-sys` 0.59 changed `HANDLE` from `usize` to `*mut c_void`. The UAC elevation code now uses `std::ptr::null_mut()` and `.is_null()` instead of literal `0`.
- **Release workflow resilience**, changed build matrix to `fail-fast: false` and downstream jobs (`update-homebrew`, `update-scoop`) to `if: !cancelled()`, so a single platform build failure no longer blocks formula/manifest updates for platforms that succeeded.

## [3.3.1] - 2026-04-05

### Fixed
- **Windows `is_installed()` always returned `false`**, the daemon autostart check via `daemon-kit` used a file-path probe that returns `None` on Windows, so `is_service_installed()` never detected an existing service. This caused `tracedecay install` to re-offer autostart every time. Now dispatches to the Windows SCM query that was already implemented but never wired up. (daemon-kit 0.1.4)
- **Windows `--enable-autostart` failed on reinstall**, running `tracedecay daemon --enable-autostart` twice would error with "service already exists". The installer now stops and removes the old service before re-creating, making the operation idempotent. (daemon-kit 0.1.4)

### Added
- **Upgrade-aware daemon restart**, the background daemon now snapshots its own binary's mtime and size at startup and checks every 60 seconds. When an upgrade is detected (via `brew upgrade`, `cargo install`, `scoop update`, or any package manager), the daemon flushes pending syncs, logs the event, and exits. The service manager (launchd `KeepAlive`, systemd `Restart=on-failure`, Windows SCM failure actions) automatically relaunches with the new binary. Previously the old version ran until the next reboot or manual restart.
- **Windows SCM failure recovery**, the Windows service is now configured with `ServiceFailureActions` (restart after 5s, then 10s) so the SCM relaunches the daemon after upgrade-triggered exits.
- **Daemon version logging**, the daemon startup log now includes the version (`v3.3.1 started, watching N projects`) so log readers can confirm which version is running after an upgrade restart.

### Changed
- Bumped `daemon-kit` dependency from 0.1.3 to 0.1.4.

## [3.3.0] - 2026-04-05

### Changed
- **Sync progress now matches full-index display**. `tracedecay sync` now shows `[current/total] syncing file (ETA: Ns)` with the braille spinner and path truncation, matching the progress display used during initial indexing. Previously sync only showed phase names without file counters or ETA.

### Added
- **MCP tool annotations**, all 34 tools now include `readOnlyHint: true` and a human-friendly `title` in their MCP annotations. Clients that support annotations can run all tracedecay tools concurrently without permission prompts and display cleaner tool names.
- **`_meta["anthropic/alwaysLoad"]`** on core tools. `tracedecay_context`, `tracedecay_search`, and `tracedecay_status` are marked for immediate loading, bypassing the client's tool-search round-trip on first use.
- **Server instructions**, the MCP `initialize` response now includes an `instructions` field guiding the model to start with `tracedecay_context` and noting all tools are read-only and safe to call in parallel.
- **MCP resources**, three resources exposed via `resources/list` and `resources/read`:
  - `tracedecay://status`, graph statistics as JSON
  - `tracedecay://files`, indexed file tree grouped by directory
  - `tracedecay://overview`, project summary with language distribution and symbol kinds
- **`tracedecay_commit_context`**, semantic summary of uncommitted changes for commit message drafting. Returns changed symbols grouped by file role (source/test/config/docs), a suggested commit category, and recent commit subjects for style matching.
- **`tracedecay_pr_context`**, semantic diff between two git refs for pull request descriptions. Returns commit log, symbols added/modified, affected tests, and impacted modules.
- **`tracedecay_simplify_scan`**, quality analysis of changed files: detects symbol duplications, dead code introductions, complexity hotspots, and high-coupling files.
- **`tracedecay_test_map`**, source-to-test mapping at the symbol level. Shows which test functions call which source functions and identifies uncovered symbols.
- **`tracedecay_type_hierarchy`**, recursive type hierarchy tree for traits, interfaces, and classes showing all implementors and extenders with file locations.
- **`tracedecay_context` extended**, new `include_code` parameter includes source code snippets for key symbols (wires through to the existing context builder). New `mode: "plan"` parameter appends extension points (public traits/interfaces with implementor counts) and test coverage for related modules.

### Changed
- Tool count increased from 29 to 34.
- Trimmed verbose tool descriptions for lower token overhead in deferred tool lists (`tracedecay_rank`, `tracedecay_coupling`, `tracedecay_port_status`, `tracedecay_port_order`, `tracedecay_affected`, `tracedecay_complexity`, `tracedecay_doc_coverage`, `tracedecay_god_class`, `tracedecay_recursion`, `tracedecay_inheritance_depth`, `tracedecay_distribution`).

## [3.2.2] - 2026-04-05

### Fixed
- **MCP tools no longer warn on patch-only updates**, the `tracedecay_status` MCP tool now uses `is_newer_minor_version` instead of `is_newer_version`, so patch-level releases (e.g. 3.2.0 → 3.2.1) no longer trigger update warnings in MCP tool output. The CLI status command continues to show all available updates.
- **Separate beta/stable update channels**. `is_newer_version` now returns `false` for cross-channel comparisons (beta vs stable). Previously a beta user could be told to upgrade to a stable release, or vice versa. Each channel now only sees updates from its own channel.

## [3.1.1] - 2026-04-02

### Fixed
- **Windows daemon service installation**. `tracedecay install` and `tracedecay daemon --enable-autostart` no longer fail on non-elevated Windows terminals. When administrator privileges are required to register the Windows Service, the process now automatically requests UAC elevation for just the service installation step; everything else continues non-elevated. ([#7](https://github.com/ScriptedAlchemy/tracedecay/issues/7))
- **Quieter version update warnings**, the CLI no longer warns about patch-only releases (e.g. 3.2.0 → 3.2.1); warnings now appear only for minor or major version bumps. The status page (`tracedecay_status` MCP tool) continues to show all available updates.

## [3.1.0] - 2026-04-01

### Fixed
- **Edge duplication during incremental sync**, reference resolution was re-resolving ALL unresolved refs on every sync (not just from changed files) and inserting duplicate edges with no deduplication. Over many syncs this caused unbounded DB growth (e.g. 5.1 GB for a 108 MB codebase). A unique index on edges and `INSERT OR IGNORE` now prevent duplicates entirely. A V5 migration automatically deduplicates existing databases on upgrade. ([#5](https://github.com/ScriptedAlchemy/tracedecay/issues/5))

### Added
- **Concurrent sync prevention**, a PID-based lockfile (`.tracedecay/sync.lock`) prevents the CLI and the background daemon from running sync simultaneously. If a sync is already in progress, the second attempt fails immediately with a clear error message. Stale locks from crashed processes are reclaimed automatically.
- **`doctor` database compaction**. `tracedecay doctor` now opens the project database, reports its size, and runs `VACUUM + ANALYZE` to reclaim space. Particularly useful after upgrading from versions affected by edge duplication.
- **Index design documentation**, new `docs/INDEX-DESIGN.md` describes the full indexing pipeline, database schema, extraction process, reference resolution, incremental sync, and how `diff_context` uses the graph.

## [3.0.1] - 2026-04-01

### Fixed
- **Safe JSON config editing**. `tracedecay install` no longer silently destroys agent config files (e.g. `opencode.json`, `settings.json`) when they contain invalid or unparseable JSON. Previously, a parse failure caused the file to be silently replaced with an empty object plus the tracedecay entry, wiping all existing configuration.

### Added
- **Atomic backup before config writes**, a `.bak` copy of the original file is created (via atomic staging) before any modification. If the install fails at any point, the original file is untouched and the backup is preserved.
- **Strict JSON/JSONC loading for edits**, new `load_json_file_strict` and `load_jsonc_file_strict` functions return an error (with a helpful hint) when an existing file cannot be parsed, instead of silently returning `{}`.
- **Atomic config writes**, new content is written to a `.new` sibling file first, then atomically renamed into place via `rename(2)`. The original file is never opened for writing, so a crash or interruption cannot leave it half-written.
- **20 regression tests** covering backup creation, strict loading, atomic writes, round-trip validation, and the end-to-end install cycle for both valid and corrupt config files.

## [3.0.0] - 2026-03-28

### Changed
- **Bundled tree-sitter grammars**, all 31 language grammars now come from the `tracedecay-large-treesitters` crate (which includes `tracedecay-medium-treesitters` and `tracedecay-lite-treesitters`). Zero individual `tree-sitter-*` crate dependencies remain in tracedecay itself. The grammar provider (`ts_provider`) is a single `LazyLock<HashMap>` lookup, replacing 100+ lines of per-crate match arms.
- **Removed vendored C grammars**, the Protobuf and COBOL grammars previously compiled from C source via `build.rs` are now vendored inside the bundled crate. tracedecay no longer needs `cc` as a build dependency.
- **Simplified feature flags**, the `lang-*` feature flags still control which extractors are compiled, but no longer pull in individual grammar crate dependencies (all grammars are always present via the bundle). The `ts-ffi`/`ts-rust`/`ts-both` grammar source selection flags have been removed.

### Added
- **Daemon install prompt**. `tracedecay install` now offers to install the background daemon as an autostart service (launchd on macOS, systemd on Linux) after agent configuration. Skips silently in non-interactive mode or when the service is already installed.
- **Last sync / Full sync in status**, the status table header now shows a third row with relative timestamps for the most recent incremental sync and the most recent full reindex, stored in the metadata table.

## [2.4.0] - 2026-03-27

### Added
- **Daemon mode**. `tracedecay daemon` watches all tracked projects for file changes and runs incremental syncs automatically; debounce configurable via `daemon_debounce` in `~/.tracedecay/config.toml` (default `"15s"`)
- **Daemon management**. `--stop`, `--status`, `--foreground` flags for process control; PID file at `~/.tracedecay/daemon.pid`
- **Autostart service**. `--enable-autostart` / `--disable-autostart` generates and manages a launchd plist (macOS) or systemd user unit (Linux); cross-platform via `daemon-kit` crate
- **Doctor daemon checks**. `tracedecay doctor` now reports daemon running status and autostart configuration
- **`daemon-kit` crate**, new standalone cross-platform daemon/service toolkit published to crates.io, using `daemonize2` on Unix and `windows-service` on Windows

## [2.3.2] - 2026-03-27

### Added
- **5 new agent integrations**. Copilot (VS Code), Cursor, Zed, Cline, and Roo Code now supported via `tracedecay install --agent <id>`; each registers the MCP server in the agent's native config format (VS Code `settings.json`, `~/.cursor/mcp.json`, Zed `settings.json`, Cline/Roo Code `cline_mcp_settings.json`)
- **Auto-detect agents**, running `tracedecay install` without `--agent` detects which agents are installed by checking their config directories; if one is found it installs directly, if multiple are found an interactive checkbox selector is shown
- **Installed-agent tracking**. `installed_agents` list in `~/.tracedecay/config.toml` tracks which integrations are active; on upgrade from older versions the list is backfilled by scanning existing configs
- **Uninstall-all**. `tracedecay uninstall` without `--agent` silently removes all tracked integrations
- **JSONC parser**. VS Code and Zed settings files (JSON with comments and trailing commas) are now parsed correctly

### Changed
- **Renamed `Agent` trait to `AgentIntegration`** and all struct names from `XxxAgent` to `XxxIntegration` for consistency; functions renamed accordingly (`get_integration`, `all_integrations`, etc.)

## [2.3.1] - 2026-03-27

### Changed
- **Version-update warning suppressed for 15 minutes**, the "Update available" notice shown after `sync` and in MCP tool responses is now suppressed for 15 minutes after it was last displayed, reducing noise for frequent users; `tracedecay status` always shows the warning regardless of suppression

## [2.3.0] - 2026-03-27

### Added
- **`--skip-folder` flag for sync**, accepts one or more folder names to exclude during indexing (e.g. `tracedecay sync --skip-folder tests benches`); each folder is converted to a `folder/**` glob pattern at runtime
- **ETA during full index**, the progress spinner now shows `[current/total]` file counts and an estimated time remaining (e.g. `[12/150] indexing src/main.rs (ETA: 8s)`)

### Changed
- `index_all_with_progress` callback signature now provides `(current, total, path)` for richer progress reporting
- Schema migration re-index also shows `[current/total]` progress

## [2.2.0] - 2026-03-27

### Changed
- **Status table title split into two rows**, top row shows version (left) and country flags (right); bottom row shows token counts right-aligned in green
- **Country flags always shown**, removed `--show-flags` option; flags are now fetched automatically and cached for 30 minutes
- **Fixed table width**, cell width capped at 32 columns (max table width 100), with a derived maximum of 25 display flags
- **Upgraded gix to v0.81.0**, from v0.72.1; added explicit `sha1` feature flag and adapted to new `ControlFlow`-based tree diff API

## [2.1.0] - 2026-03-26

### Added
- **QuickBASIC 4.5 language support**, new `QuickBasicExtractor` handles `.bi` (include) and `.bm` (module) files, sharing the QBasic grammar under the existing `lang-qbasic` feature flag (31 languages total)
- **`gix` for native git operations**, replaced `Command::new("git")` shell-outs with the `gix` crate (minimal features: `revision` + `blob-diff`), removing the runtime dependency on a `git` binary for commit counting and tree diffing
- **Test coverage improvements**. 77 new tests across 6 files:
  - `complexity_test.rs` (18 tests), direct tests for the complexity counting algorithm: branches, loops, nesting, unsafe blocks, unwrap/expect detection, assertion counting
  - `rust_extraction_test.rs` (17 tests). Rust extractor: functions, structs, enums, traits, impls, modules, async, visibility, derive macros, call sites
  - `display_test.rs` (10 tests), formatting functions with boundary values
  - `php_extraction_test.rs` (11 tests), classes, interfaces, traits, namespaces, enums, visibility, inheritance
  - `ruby_extraction_test.rs` (9 tests), classes, modules, methods, inheritance, constants, nested classes
  - `quickbasic_extraction_test.rs` (12 tests). QB4.5-specific parsing (REDIM, SLEEP, ERASE), SUBs, FUNCTIONs, TYPEs, call sites

### Changed
- **Legacy BASIC grammars updated to 0.2.0**. `tree-sitter-qbasic`, `tree-sitter-msbasic2`, and `tree-sitter-gwbasic` bumped from 0.1 to 0.2, adding 27 new AST node types for QuickBasic 4.5 constructs (REDIM, SLEEP, ERASE, SHELL, metacommands, and more)
- `git_commits_since` now uses `gix` revision walk with `ByCommitTimeCutoff` sorting, which is more efficient than the previous `git log` approach as gix stops walking once all queued commits are older than the cutoff
- `handle_changelog` tree diff now uses `gix` tree-to-tree comparison with rename tracking, replacing `git diff --name-only`

## [2.0.3] - 2026-03-26

### Fixed
- **Windows: sync re-adding files**, normalize all relative file paths to forward slashes in the scanner, preventing path mismatch between index and sync on Windows
- **Windows: wrong upgrade command**, detect Scoop installations (`\scoop\` in binary path) and suggest `scoop update tracedecay` instead of `cargo install tracedecay`
- **Windows: git hook backslashes**, write forward slashes in `core.hooksPath` and the post-commit hook snippet, since Git's shell expects `/` separators
- **Scoop bucket structure**, moved manifest to `bucket/` subdirectory for better compatibility with `scoop update`
- **Double-counted token savings**. "Global" total no longer includes the current project's count; display now shows "Project" and "All projects" labels

## [2.0.2] - 2026-03-26

### Fixed
- COBOL tree-sitter scanner uses fixed-size arrays instead of C99 variable-length arrays, fixing MSVC compilation failure on Windows that blocked the v2.0.0 Scoop manifest update

## [2.0.0] - 2026-03-26

### Added

#### 16 new language extractors (15 → 30 languages)
- **Swift**, classes, structs, protocols, enums, extensions, init constructors, async methods, visibility modifiers, inheritance
- **Bash**, functions, `readonly` constants, `source` imports, command call sites, comment docstrings
- **Lua**, functions, colon-methods (OOP via metatables), `require()` imports, LDoc comments, `local` constants
- **Zig**, structs, enums, unions, pub/private visibility, `@import` resolution, `test` blocks as functions, doc comments
- **Protobuf**. `message` → `ProtoMessage`, `service` → `ProtoService`, `rpc` → `ProtoRpc` (new node kinds), enums, fields with type signatures, nested messages, `oneof`, package, imports
- **Nix**, functions, modules (attrsets), constants, `inherit` as imports, `apply_expression` call sites, `#` comments
- **VB.NET**, classes, structures, interfaces, modules, enums, `Sub`/`Function`, `Sub New` constructors, properties, `Inherits`/`Implements`, XML doc comments
- **PowerShell**, functions, typed constants, `Import-Module` / dot-source imports, command call sites, `<# ... #>` block comments
- **Batch/CMD**, labels as functions, `SET` as constants, `CALL :label` as call sites, `REM` docstrings (no complexity counting, too flat)
- **Perl**. `sub` functions/methods, `package` as modules, `use`/`require` imports, `our` constants, method invocations (`->`), `#` comments
- **Objective-C**. `@interface`/`@implementation`/`@protocol`, instance (`-`) and class (`+`) methods, `@property`, `NS_ENUM`, `#import`, message expression call sites, inheritance and protocol conformance
- **Fortran**. `module`, `program`, `subroutine`, `function`, derived `type` with fields, `type extends()` inheritance, `interface`, `parameter` constants, `use` imports, `!` comments
- **COBOL**. `PROGRAM-ID` as module, paragraph labels as functions, `WORKING-STORAGE` data items as fields/constants, `PERFORM` as call sites, `REM` comments (vendored grammar)
- **MS BASIC 2.0**, subroutine synthesis from `REM...RETURN` blocks, `LET` constants, `GOSUB`/`GOTO` call sites
- **GW-BASIC**. `DEF FN` functions, `WHILE/WEND` loops, subroutine synthesis, typed constants
- **QBasic**. `SUB`/`FUNCTION` blocks, `TYPE...END TYPE` as structs with fields, `CONST`, `DIM SHARED`, `CALL` sites, `SELECT CASE`

#### Enhanced Nix extraction
- **Derivation field extraction**. `mkDerivation`, `mkShell`, `buildPythonPackage`, `buildGoModule`, `buildRustPackage`, `buildNpmPackage` calls have their attrset arguments extracted as `Field` nodes (`pname`, `version`, `buildInputs`, `nativeBuildInputs`, `src`, `meta`, etc.)
- **Import path resolution**. `import ./path.nix` creates a `Use` node with a `Uses` unresolved ref, enabling cross-file dependency tracking via `tracedecay_callers` and `tracedecay_impact`
- **Flake output schema awareness**, in `flake.nix` files, standard output attributes (`packages`, `devShells`, `apps`, `nixosModules`, `nixosConfigurations`, `overlays`, `lib`, `checks`, `formatter`) are force-classified as `Module` nodes with recursive child extraction

#### Feature flag tiers
- Three compilation tiers via Cargo feature flags to control binary size:
  - **`lite`** (11 languages, always compiled): Rust, Go, Java, Scala, TypeScript/JS, Python, C, C++, Kotlin, C#, Swift
  - **`medium`** (20 languages): lite + Dart, Pascal, PHP, Ruby, Bash, Protobuf, PowerShell, Nix, VB.NET
  - **`full`** (30 languages, default): medium + Lua, Zig, Objective-C, Perl, Batch/CMD, Fortran, COBOL, MS BASIC 2.0, GW-BASIC, QBasic
- Individual `lang-*` feature flags for cherry-picking languages (e.g., `--no-default-features --features lang-nix,lang-bash`)
- `default = ["full"]`, existing users get all 30 languages with no config changes

#### New node kinds
- `ProtoMessage`. Protobuf message definitions
- `ProtoService`. Protobuf service definitions
- `ProtoRpc`. Protobuf RPC method definitions

#### Porting assessment tools
- **`tracedecay_port_status`**, compare symbols between source and target directories within the same project to track porting progress; matches by name with cross-language kind compatibility (`class` ↔ `struct`, `interface` ↔ `trait`); reports matched/unmatched/target-only counts and coverage percentage
- **`tracedecay_port_order`**, topological sort of source symbols for porting; uses Kahn's algorithm on the internal dependency graph to produce levels (port leaves first, then dependents); detects and reports dependency cycles

#### Agent prompt improvements
- **SQLite fallback instruction**, agents are told to query `.tracedecay/tracedecay.db` directly via SQL when MCP tools can't answer a code analysis question
- **Improvement feedback loop**, agents propose opening a GitHub issue when they discover an extractor/schema/tool gap, reminding the user to strip sensitive data

### Changed
- Cargo.toml `description` now lists lite-tier languages with "and many more" instead of all 30
- Vendored tree-sitter grammars for Protobuf and COBOL (no compatible crates for tree-sitter 0.26)

### Breaking
- Tree-sitter grammar dependencies for medium/full tier languages are now **optional** behind feature flags. Downstream crates depending on specific extractors must enable the corresponding `lang-*` feature.
- `cargo install tracedecay --no-default-features` now builds a **lite** binary (11 languages) instead of the previous 15. To get the old behavior, use `cargo install tracedecay` (default = full, 30 languages).
- Three new `NodeKind` variants (`ProtoMessage`, `ProtoService`, `ProtoRpc`) added, code matching exhaustively on `NodeKind` will need updating.

### Upgrade guide
```bash
cargo install tracedecay          # or: brew upgrade tracedecay
tracedecay install                # re-run to get updated prompt rules
tracedecay sync --force           # re-index to pick up new language extractors
```

## [1.10.0] - 2026-03-26

### Added
- **Version update notifications**, the MCP server checks GitHub releases (with a 5-minute cache) and warns users when a newer version is available, via both a `notifications/message` logging notification and a text block prepended to tool responses
- **Global git post-commit hook**. `tracedecay install` now offers to install a global `post-commit` hook that auto-runs `tracedecay sync` after each commit, keeping the index up to date without manual intervention
- MCP `logging` capability advertised in `initialize` response
- Minimal gitconfig parser for reading `core.hooksPath` from `~/.gitconfig` and `~/.config/git/config` without shelling out to `git`
- 12 unit tests for gitconfig parsing, insertion, and tilde expansion

## [1.8.3] - 2026-03-26

### Fixed
- OpenCode MCP config uses `mcp` key (not `mcpServers`) with `"type": "local"` and `"command": [bin, "serve"]` array format, matching the current OpenCode schema
- Removed legacy `~/.opencode.json` fallback, config always writes to `~/.config/opencode/opencode.json` (or `$XDG_CONFIG_HOME`)
- Healthcheck validates the `command` array contains `"serve"` instead of checking `args`

## [1.8.2] - 2026-03-26

### Fixed
- OpenCode config path resolution now checks `~/.config/opencode/opencode.json` (modern location) before `$XDG_CONFIG_HOME` and `~/.opencode.json` (legacy)
- OpenCode prompt path prefers `~/.config/opencode/OPENCODE.md` when the modern config directory exists

## [1.8.1] - 2026-03-26

### Added
- **OpenCode agent** (`tracedecay install --agent opencode`), registers MCP server in `.opencode.json`, appends prompt rules to `OPENCODE.md`; healthcheck validates config and prompt file
- **Codex CLI agent** (`tracedecay install --agent codex`), registers MCP server in `~/.codex/config.toml` with auto-approval for all 27 tools, appends prompt rules to `~/.codex/AGENTS.md`; healthcheck validates config, tool approval counts, and prompt file
- TOML helpers (`load_toml_file`, `write_toml_file`) in agents module for Codex config support
- `TOOL_NAMES` constant with bare tool names (without agent-specific prefix) for cross-agent use

### New files
- `src/agents/opencode.rs`. `OpenCodeAgent` implementing `Agent`
- `src/agents/codex.rs`. `CodexAgent` implementing `Agent`

## [1.8.0] - 2026-03-26

### Added
- **Multi-agent architecture** with a trait-based `Agent` abstraction (`install`, `uninstall`, `healthcheck`) to support CLI agents beyond Claude Code
- `tracedecay install [--agent NAME]` replaces `claude-install`, defaults to `claude` when no agent is specified
- `tracedecay uninstall [--agent NAME]` replaces `claude-uninstall`, defaults to `claude`
- `tracedecay doctor [--agent NAME]` now checks all registered agents by default; use `--agent` to narrow to one
- Agent registry with `get_agent()`, `all_agents()`, and `available_agents()` for programmatic access
- `tracedecay install --agent unknown` returns a clear error listing available agents

### Changed
- Extracted ~600 lines of Claude-specific install/uninstall/doctor logic from `main.rs` into `src/agents/claude.rs`
- Shared helpers (`load_json_file`, `write_json_file`, `which_tracedecay`, `home_dir`, `DoctorCounters`, `EXPECTED_TOOL_PERMS`) moved to `src/agents/mod.rs`
- Error messages updated from `tracedecay claude-install` to `tracedecay install`
- Backward compatibility preserved: `tracedecay claude-install` and `tracedecay claude-uninstall` still work as aliases

### New files
- `src/agents/mod.rs`. `Agent` trait, `InstallContext`, `HealthcheckContext`, `DoctorCounters`, agent registry, shared helpers
- `src/agents/claude.rs`. `ClaudeAgent` implementing `Agent`

## [1.7.1] - 2026-03-25

### Fixed
- Database schema migrations now trigger an automatic full re-index instead of printing a warning asking users to run `tracedecay sync --full` manually

### Changed
- Decomposed 6 oversized functions into small orchestrators + helpers for NASA Power of 10 Rule 4 compliance (no function exceeds 47 lines):
  - `run_doctor` (389 → 31 lines + 14 helpers)
  - `claude_install` (265 → 35 lines + 8 helpers)
  - `claude_uninstall` (160 → 16 lines + 6 helpers)
  - `print_status_table` (179 → 22 lines + 6 helpers)
  - `extract_symbols_from_query` (147 → 13 lines + helper)
  - `get_tool_definitions` (445 → 30 lines + 27 per-tool `def_*()` helpers)
- Added 84 `debug_assert!` preconditions and postconditions across 10 source files for NASA Power of 10 Rule 5 compliance (zero overhead in release builds)

## [1.7.0] - 2026-03-25

### Added
- **3 new safety metrics on every function/method node** extracted from the AST during indexing, enabling NASA Power of 10 compliance audits without grep:
  - `unsafe_blocks`, counts unsafe blocks/statements (Rust `unsafe {}`, C# `unsafe {}`)
  - `unchecked_calls`, counts force-unwrap and unchecked operations (Rust `.unwrap()`/`.expect()`, TypeScript `!`, Kotlin `!!`, Java `.get()` on Optional, Scala `.get()`, Ruby `.fetch()`)
  - `assertions`, counts assertion calls per function (Rust `assert!`/`debug_assert!`, Java `assertEquals`, Python `assertEqual`, Go `require`, C++ `EXPECT_EQ`/`ASSERT_TRUE`, and framework-specific variants for all 15 languages)
- Extended `ComplexityConfig` with 6 new fields (`unsafe_types`, `unchecked_types`, `unchecked_methods`, `call_expression_types`, `call_method_field`, `assertion_names`, `macro_invocation_types`) to support cross-language detection
- `count_complexity` now accepts source bytes for method-name and macro-name matching in call expressions
- DB migration V4 adds `unsafe_blocks`, `unchecked_calls`, and `assertions` columns to the nodes table
- `tracedecay_node` and `tracedecay_complexity` MCP tools now include the 3 new fields in their responses
- Migration log message advises users to run `tracedecay sync --full` to populate new columns for existing data

## [1.6.2] - 2026-03-25

### Fixed
- Suppressed the "new tracedecay tool(s) not yet permitted" warning when running `tracedecay claude-install`, since that command is about to fix the permissions anyway

## [1.6.1] - 2026-03-25

### Fixed
- `claude-install` now registers all 27 tool permissions. 9 tools added in v1.6.0 (`complexity`, `coupling`, `distribution`, `doc_coverage`, `god_class`, `inheritance_depth`, `largest`, `rank`, `recursion`) were missing from `EXPECTED_TOOL_PERMS`, so `claude-install` didn't grant them and `doctor` didn't flag them
- README permissions example updated to show all 27 tools (was showing only 9)
- README: fixed MCP server location reference (`~/.claude.json`, not `~/.claude/settings.json`)

## [1.6.0] - 2026-03-25

### Added
- 9 new MCP tools (27 total) for codebase analytics, code quality, and guideline compliance:
  - `tracedecay_rank`, rank nodes by relationship count with direction support (incoming/outgoing); answers "most implemented interface", "class that implements the most interfaces", etc.
  - `tracedecay_largest`, rank nodes by line count; find largest classes, longest methods
  - `tracedecay_coupling`, rank files by fan-in (most depended-on) or fan-out (most dependencies)
  - `tracedecay_inheritance_depth`, find deepest class hierarchies via recursive CTE on extends chains
  - `tracedecay_distribution`, node kind breakdown per file/directory with summary mode
  - `tracedecay_recursion`, detect recursive/mutually-recursive call cycles (NASA Power of 10, Rule 1)
  - `tracedecay_complexity`, rank functions by composite complexity score with real cyclomatic complexity from AST
  - `tracedecay_doc_coverage`, find public symbols missing documentation (Rust guidelines M-CANONICAL-DOCS)
  - `tracedecay_god_class`, find classes with the most members (methods + fields)
- **Complexity metrics on every function/method node**. 4 new columns extracted from the AST during indexing:
  - `branches`, branching statements (if, match/switch arms, ternary, catch). CC = branches + 1.
  - `loops`, loop constructs (for, while, loop, do). Enables NASA Rule 2 audits.
  - `returns`, early exits (return, break, continue, throw).
  - `max_nesting`, deepest brace nesting level. Enables NASA Rule 1 (≤4 levels) audits.
- Generic `count_complexity()` helper with per-language configs for all 15 supported languages
- DB migration V3 adds the 4 complexity columns to the nodes table
- All new tools use efficient SQL queries (JOINs, GROUP BY, recursive CTEs) instead of loading all edges into memory

## [1.5.4] - 2026-03-25

### Fixed
- Token counter inflation: `tracedecay_files` no longer accumulates tokens saved (listing file names is metadata, not a file-read substitute)
- Worldwide counter staleness: periodic flush every 30 seconds during MCP sessions instead of only on shutdown
- Shutdown flush was effectively a no-op (delta always 0 because `accumulate_tokens_saved` already upserted the current value to global DB); now uses `last_flushed_tokens` to correctly track remaining delta

## [1.5.1] - 2026-03-25

### Added
- `tracedecay doctor` command, comprehensive health check of binary, project index, global DB, user config, Claude Code integration (MCP server, hook, permissions, CLAUDE.md), and network connectivity
- Stale install warning: automatically detects when `claude-install` needs re-running due to new tool permissions and warns on every CLI command

### Added
- 9 new MCP tools (18 total):
  - `tracedecay_dead_code`, find unreachable symbols with no incoming edges
  - `tracedecay_diff_context`, semantic context for changed files (modified symbols, dependencies, affected tests)
  - `tracedecay_module_api`, public API surface of a file or directory
  - `tracedecay_circular`, detect circular file dependencies
  - `tracedecay_hotspots`, most connected symbols by edge count
  - `tracedecay_similar`, find symbols with similar names
  - `tracedecay_rename_preview`, all references to a symbol
  - `tracedecay_unused_imports`, import statements never referenced
  - `tracedecay_changelog`, semantic diff between two git refs
- `get_all_edges()`, `get_nodes_by_file()`, `get_all_nodes()`, `get_incoming_edges()`, `get_outgoing_edges()` delegation methods on `TraceDecay`
- `find_circular_dependencies()` graph query for file-level cycle detection
- `tracedecay status` prompts to create index if none exists (Y/n)
- Country flags in status output via `--show-flags`

## [1.4.3] - 2026-03-25

### Added
- Country flags row in `tracedecay status`, shows emoji flags of countries where tracedecay is used, centered below the token counters
- `fetch_country_flags()` in cloud module (500ms timeout, best-effort)
- Flags truncated with ellipsis if they exceed the available table width

## [1.4.2] - 2026-03-25

### Added
- PHP language support (`.php`), functions, classes, methods, traits, interfaces, enums, constants, properties, namespaces, imports, and call sites
- Ruby language support (`.rb`), methods, classes, modules, constants, inheritance, and call sites

## [1.4.1] - 2026-03-25

### Added
- Cross-platform release workflow. GitHub Actions builds prebuilt binaries for macOS (ARM), Linux (x86_64, ARM64), and Windows (x86_64) on every release
- Scoop package manager support for Windows (`scoop install tracedecay`)
- Automated Scoop bucket updates on release
- Automated Homebrew formula + bottle updates on release

### Changed
- README updated with all install methods (brew, scoop, cargo, prebuilt binaries)

## [1.4.0] - 2026-03-25

### Added
- Worldwide tracedecayd counter, aggregates anonymous token counts across all tracedecay users via Cloudflare Worker + Upstash Redis
- `tracedecay status` shows three tiers: Local, Global, and Worldwide token counts
- `tracedecay disable-upload-counter` / `tracedecay enable-upload-counter` commands to opt out of uploading
- All upload state stored transparently in `~/.tracedecay/config.toml`
- Version check on `status` (5-min cache) and `sync` (parallel, no added latency) with auto-detected upgrade command (cargo/brew)
- First-run notice informing users about the worldwide counter and how to opt out
- Flush cooldown (60s) after failed uploads to prevent sluggish CLI during outages
- Network Calls & Privacy section in README documenting all outbound requests

### Changed
- `update_global_db()` now computes tracedecayd deltas for accurate pending upload accumulation
- Moved Cloudflare Worker source to separate `tracedecay-cloud` repository

## [1.3.0] - 2026-03-24

### Added
- User-level global database (`~/.tracedecay/global.db`) that tracks all TraceDecay projects and their cumulative saved tokens
- `tracedecay_status` and CLI `tracedecay status` now report both local (project) and global (all projects) tokens saved when the global DB is available
- All CLI entry points (`sync`, `status`, `claude-install` init) register the project in the global DB on every run
- MCP server updates the global DB on every token accumulation and on shutdown (best-effort, no locking)

### Changed
- `print_status_table` title row shows `Local ~X  Global ~Y` when global data is available, falls back to `Tokens saved ~X` otherwise

## [1.2.1] - 2026-03-24

### Fixed
- Renamed all remaining `codegraph` references in release workflow, Homebrew formula, setup script, and hook to `tracedecay`
- Release workflow now produces `tracedecay` binary, bottles, and source tarballs (was still using `codegraph` names)
- Homebrew formula class renamed from `Codegraph` to `TraceDecay` with updated URLs
- Setup script variable `CODEGRAPH_BIN` renamed to `TRACEDECAY_BIN`
- CLAUDE.md marker in setup script updated to use `TraceDecay` name

## [1.2.0] - 2026-03-24

### Added
- `claude-install` CLI command, configures Claude Code integration (MCP server, permissions, hook, CLAUDE.md rules) in a single step, replacing the bash `setup.sh` script
- `hook-pre-tool-use` hidden CLI command, cross-platform PreToolUse hook handler written in pure Rust (no bash/jq dependency), blocks Explore agents and exploration-style prompts

### Removed
- Embedded bash hook script, the hook is now a native Rust subcommand

## [1.1.0] - 2026-03-24

### Added
- `tracedecay files` CLI command, list indexed files with `--filter` (directory prefix), `--pattern` (glob), and `--json` output
- `tracedecay affected` CLI command. BFS through file dependency graph to find test files impacted by source changes; supports `--stdin` (pipe from `git diff --name-only`), `--depth`, `--filter`, `--json`, `--quiet`
- `tracedecay_files` MCP tool, file listing with path/pattern filtering, flat or grouped-by-directory output
- `tracedecay_affected` MCP tool, find affected test files via file-level dependency traversal
- Graceful shutdown handler for MCP server, persists tokens-saved counter, checkpoints SQLite WAL, and logs session summary on SIGINT/SIGTERM
- `Database::checkpoint()` method for WAL cleanup on shutdown

## [1.0.1] - 2026-03-24

### Changed
- Increased ANSI logo size by 25%

## [1.0.0] - 2026-03-24

### Changed
- **Renamed project from `token-codegraph` to `tracedecay`**
- Crate name: `tracedecay` (was `token-codegraph`)
- Binary name: `tracedecay` (was `codegraph`)
- Data directory: `.tracedecay/` (was `.codegraph/`)
- MCP tool prefix: `tracedecay_*` (was `codegraph_*`)
- Version bump to 1.0.0

### Added
- TypeScript/JavaScript language support (.ts, .tsx, .js, .jsx)
- Python language support (.py)
- C language support (.c, .h)
- C++ language support (.cpp, .hpp, .cc, .cxx, .hh)
- Kotlin language support (.kt, .kts)
- Dart language support (.dart)
- C# language support (.cs)
- Pascal language support (.pas, .pp, .dpr)
- Legacy `.codegraph/` directory detection with migration warning
- CHANGELOG.md for tracking version history

## [0.6.0]

### Added
- Scala language support (.scala, .sc)

### Fixed
- Self-animating spinner with cursor hiding and path truncation
- Show each language as its own cell in status table

### Changed
- Show indexed languages in status, fix multi-language file discovery

## [0.5.2]

### Changed
- Update repo URLs after GitHub rename to tracedecay
- Rename crate to tracedecay for crates.io

## [0.5.1]

### Added
- Compact bordered table for status output

## [0.5.0]

### Added
- Java language support (.java)
- Go language support (.go)
- ANSI logo and crates.io readiness

### Changed
- NASA rules compliance improvements

## [0.4.2]

### Added
- Versioned DB migration system with exclusive locking

### Fixed
- Create metadata table on open for existing databases

## [0.4.1]

### Added
- Show version number in tracedecay status
- Persist tokens-saved counter to database
- Show indexed token count in tracedecay status

### Changed
- Update dependencies

## [0.4.0]

### Added
- Initial Rust language support (.rs)
- Replace rusqlite with native libsql (Turso) crate
- Sync progress spinner and post-commit hook
- Prompt to create index when invoked with no command
- Install section with setup script and hooks

### Changed
- Replace `index` command with `sync --force`

## [0.3.0]

### Added
- MCP tool call logging to stderr
- Merge init and index into a single command

### Fixed
- Harden MCP inputs and prevent path traversal

## [0.2.0]

### Added
- Go extractor with deep extraction support
- Java extractor with deep extraction support
- LanguageExtractor trait and LanguageRegistry for multi-language dispatch
- Runtime stats tracking to MCP server
- Homebrew release workflow

### Fixed
- Sanitize FTS5 search queries to handle special characters
- Address code review findings (UTF-8 safety, FK violations, stats accuracy)

## [0.1.0]

### Added
- MCP server (JSON-RPC 2.0 over stdio)
- CLI interface and TraceDecay orchestrator
- Vector embeddings for semantic search
- Context builder for AI-ready code graph context
- Incremental sync for detecting file changes
- Graph traversal and query operations
- Reference resolution module
- Tree-sitter Rust extraction module
- libsql database layer with full CRUD operations
- Configuration module with glob-based file filtering
- Core types and error handling scaffold
[6.1.1]: https://github.com/ScriptedAlchemy/tracedecay/releases/tag/v6.1.1
[--help]: https://github.com/ScriptedAlchemy/tracedecay/releases/tag/v--help
[0.0.2]: https://github.com/ScriptedAlchemy/tracedecay/releases/tag/v0.0.2
