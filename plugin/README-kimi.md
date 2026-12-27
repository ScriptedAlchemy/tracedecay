# TraceDecay for Kimi Code

The [Kimi plugin](.kimi-plugin/plugin.json) registers `PostToolUse` and `Stop`.
Use provider `kimi_code` in the [session capture guide](README-host-bundles.md).
Kimi supplies tool details and a stop boundary. Capture records a gap for each.

Register MCP separately in the Kimi session or user `mcp.json`.
Use `tracedecay` with arguments `[".", "--mcp"]` when Kimi starts in the checkout root,
and set `TRACEDECAY_MCP_ANSWERS` to `text` in its `env` for [short answers](t3/STANDALONE.md#mcp-over-standard-input-and-output).
