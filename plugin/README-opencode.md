# TraceDecay for OpenCode 2

The [MCP plugin](opencode/tracedecay-mcp.ts) uses the directory of the current
OpenCode location. The [JSON registration](opencode/opencode.registration.json)
uses the process working directory and requires launch at the checkout root.
OpenCode 2 has no LSP registration.

OpenCode lists MCP tools in its prompt only up to a fixed size, which its own tools share.
It then leaves out the largest, `tracedecay_project_code`, and tells the model to
find it with `search`. The tool can be called either way.

The [event plugin](opencode/tracedecay.ts) subscribes to `execute.after` and
execution success, failure, and interruption. It only forwards a locationless
boundary after seeing its session in the owning location. Deletion or a move
ends ownership. Hook receipts never enter model context.
Use provider `opencode` in the [session capture guide](README-host-bundles.md).
