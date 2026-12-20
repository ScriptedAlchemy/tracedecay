# TraceDecay for ChatGPT

The [plugin manifest](plugin.json) and [MCP registration](mcp.json) expose the
local `graph` server over stdio. ChatGPT controls plugin registration.
The host must be able to run the installed `tracedecay` executable.
If the host starts outside your checkout, set the first argument in the
registration to the checkout's absolute path. Keep `--mcp` as the second argument.
The bundle does not register conversation hooks or a language server.
