# Standalone caller matrix

Use the [standalone reference](STANDALONE.md) for the commands and
[workflow ownership](OWNERSHIP.md) for storage and upgrade boundaries.

| Entry point | What the caller can verify | Behavioral tests |
| --- | --- | --- |
| CLI and worker | File impact, reaching tests, saved edits, query cancellation and checkout replacement | [Caller and test fixture](test/standaloneCallerMatrix.test.mjs), [worker lifecycle](test/workerLifecycleNative.test.mjs), [deadlines](test/standaloneDeadline.test.mjs) |
| MCP | Four code tools by default. Explicit history adds read-only conversation and decision tools. | [Framed MCP requests](test/standaloneMcp.test.mjs) |
| LSP | Full-text editor buffers, source evidence, UTF-16 positions, cancellation and close | [Protocol](test/lspServer.test.mjs), [native reader](test/lspNative.test.mjs) |
| Decisions | Project sharing, citation freshness, feedback conflicts, retraction and captures during a pending save | [Installed decision requests](test/standaloneDecisions.test.mjs) |
| Hooks and history | Provider observations, missing evidence, consent, redaction and handoff | [Provider fixtures](test/providerHook.test.mjs), [conversation reads](test/standaloneConversation.test.mjs) |
| Automation | Scheduled work, dispatch admission, receipt recovery, erasure and isolation | [CLI and scheduler](test/automationStandalone.test.mjs), [erasure](test/summaryErasureAdversarial.test.mjs), [scope](test/summaryScopeAdversarial.test.mjs) |
| SDK and dashboard | Offline install, source lookup, decision persistence, stale writes and private access | [Installed packages](../../sdks/typescript/test/installed-package.test.mjs) |
| Release | Offline npm install, native code queries and packaged servers | [Package tests](test/standalonePackage.test.mjs), [npm registry installs](test/npmPackages.test.mjs), [MCPB exercise](../../scripts/build-mcpb.py) |
| T3 | Hosted startup and worker restart without a TraceDecay daemon | [Hosted startup](test/hostedStartup.test.mjs) |
| T3 project memory | Fact tools and retries, recall across threads and restarts, erasure, project isolation and the panel | [Facts](test/facts.test.mjs), [panel](test/panelFacts.test.mjs) |

For native tests, point `TRACEDECAY_ENGINE_ADDON` at the Bazel-built addon
or supply the installed resource directory described in the [distribution
guide](DISTRIBUTION.md). The package test requires `TD_STANDALONE_TARBALL`.
The SDK test also requires `TD_DASHBOARD_TARBALL` and accepts
`TRACEDECAY_SDK_TARBALL` for the exact SDK being released. The T3 integration
workflow supplies the pinned host and its feature SDK for hosted journeys.
