# TraceDecay for Codex

The [Codex manifest](.codex-plugin/plugin.json) selects the [graph MCP server](.mcp.json)
and [native hook groups](hooks/hooks-codex.json). Launch Codex at the checkout root.
The command `tracedecay . --mcp` exposes the standalone code queries with their schemas.

Review the commands in Codex with `/hooks`. To record prompts and final responses,
follow the [session capture guide](README-host-bundles.md) with provider `codex`.
Trusting a hook in Codex does not grant consent to store messages.
