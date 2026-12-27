# Kiro integration

Register TraceDecay through [Kiro's MCP settings](https://kiro.dev/docs/cli/mcp/configuration/).
In the workspace's `.kiro/settings/mcp.json`, add the server alongside the
existing entries. Replace the example path with the absolute Git checkout.

```json
{
  "mcpServers": {
    "tracedecay": {
      "command": "tracedecay",
      "args": ["/path/to/checkout", "--mcp"],
      "env": { "TRACEDECAY_MCP_ANSWERS": "text" },
      "disabled": false
    }
  }
}
```

Check the effective workspace setting if you also use a global server.
The standalone CLI leaves Kiro profiles, steering and tool approvals to
the host. Remove the registration in Kiro to disconnect the server.

For optional prompt capture, follow the [host instructions](../plugin/README-host-bundles.md)
and use the [Kiro hook](../plugin/hooks/hooks-kiro.json) in a session with
an explicit grant. It receives the user prompt only.
