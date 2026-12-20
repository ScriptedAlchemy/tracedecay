# TraceDecay for Cursor

The [Cursor manifest](.cursor-plugin/plugin.json) selects
[mcp-cursor.json](mcp-cursor.json) and [Cursor hooks](hooks/hooks-cursor.json).
Launch the MCP server at the checkout root with `tracedecay . --mcp`.
Cursor controls tool approvals. Review the four tools listed in the
[host guide](README-host-bundles.md) before changing an allowlist.
A project or account `permissions.json` can replace the in-app MCP allowlist.

The [desktop extension](cursor-native-extension/README.md) starts a language server
for one trusted folder. The hook provider is `cursor`. It uses `conversation_id`
and a single `workspace_roots` entry. Cloud agents can have different registration
support. Desktop installation does not establish cloud delivery.
