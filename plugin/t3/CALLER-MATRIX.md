# Standalone caller matrix

Use the [standalone reference](STANDALONE.md) for the commands and
[workflow ownership](OWNERSHIP.md) for storage and upgrade boundaries.

| Entry point | What the caller can verify | Behavioral tests |
| --- | --- | --- |
| CLI and worker | File impact, reaching tests, saved edits, query cancellation and checkout replacement | [Caller and test fixture](test/standalone/standaloneCallerMatrix.test.ts), [worker lifecycle](test/workers/workerLifecycleNative.test.ts), [deadlines](test/standalone/standaloneDeadline.test.ts) |
| MCP | Four code tools by default. Explicit history adds read-only conversation and decision tools. | [Framed MCP requests](test/standalone/standaloneMcp.test.ts) |
| LSP | Full-text editor buffers, source evidence, UTF-16 positions, cancellation and close | [Protocol](test/standalone/lspServer.test.ts), [native reader](test/standalone/lspNative.test.ts) |
| Decisions | Project sharing, citation freshness, feedback conflicts, retraction and captures during a pending save | [Installed decision requests](test/memory/standaloneDecisions.test.ts) |
| Hooks and history | Provider observations, missing evidence, consent, redaction and handoff | [Provider fixtures](test/providers/providerHook.test.ts), [conversation reads](test/history/standaloneConversation.test.ts) |
| Automation | Scheduled work, dispatch admission, receipt recovery, erasure and isolation | [CLI and scheduler](test/automation/automationStandalone.test.ts), [erasure](test/summaries/summaryErasureAdversarial.test.ts), [scope](test/summaries/summaryScopeAdversarial.test.ts) |
| SDK and dashboard | Offline install, source lookup, decision persistence, stale writes and private access | [Installed packages](../../sdks/typescript/test/installed-package.test.mjs) |
| Release | Offline npm install, native code queries and packaged servers | [Package tests](test/release/standalonePackage.test.ts), [npm registry installs](test/release/npmPackages.test.ts), [MCPB exercise](../../scripts/build-mcpb.py) |
| T3 | Hosted startup and worker restart without a TraceDecay daemon | [Hosted startup](test/host/hostedStartup.test.ts) |
| T3 project memory | Fact tools and retries, recall across threads and restarts, erasure, project isolation and the panel | [Facts](test/memory/facts.test.ts), [panel](test/panels/panelFacts.test.ts) |

For native tests, point `TRACEDECAY_ENGINE_ADDON` at the Bazel-built addon
or supply the installed resource directory described in the [distribution
guide](DISTRIBUTION.md). The package test requires `TD_STANDALONE_TARBALL`.
The SDK test also requires `TD_DASHBOARD_TARBALL` and accepts
`TRACEDECAY_SDK_TARBALL` for the exact SDK being released. The T3 integration
workflow supplies the pinned host and its feature SDK for hosted journeys.
