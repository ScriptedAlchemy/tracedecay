# TraceDecay for Claude Code

The [Claude manifest](.claude-plugin/plugin.json) selects
[Claude hooks](hooks/hooks-claude.json) and the [language server](.lsp.json).
The [graph MCP server](.mcp.json) runs `tracedecay . --mcp`.
Launch it at the Git checkout root. The LSP command is `tracedecay . --lsp`.

Use the [session capture guide](README-host-bundles.md) with provider `claude`.
Only the final assistant field on `Stop` supplies message text.
