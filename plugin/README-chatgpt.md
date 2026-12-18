# TraceDecay ChatGPT bundle

This Agent Plugins bundle connects ChatGPT to the local
TraceDecay daemon through the code-graph MCP server, `graph`. The daemon
supplies every answer from its index of your checkout. It reports project
status separately and includes relation generations in each response. Symbol
and impact reads do not report snapshot identity.

## Contents

- `plugin.json` and `mcp.json` are the portable Agent Plugins manifests.
  `mcp.json` declares only the `graph` stdio server.
- `assets/chatgpt.svg` is the manifest icon.

## Requirements

- TraceDecay installed. The lifecycle pins the resolved TraceDecay binary for
  the `graph` MCP server.
- The TraceDecay daemon (`tracedecay serve`) with at least one registered
  project.

## Installing

`tracedecay install --agent chatgpt` stages this bundle at
`~/.tracedecay/host-bundle-stage/chatgpt/tracedecay` and reports host
registration as unverifiable with exit code 0. ChatGPT requires you to
register plugins and connectors through its
developer-mode connector setup or plugin flow. TraceDecay cannot activate
the bundle for you.

Install the staged bundle through ChatGPT's plugin flow, which launches
`graph` from `mcp.json` over stdio. To refresh an existing install, run
`tracedecay update-plugin` before registering the updated bundle.

`tracedecay uninstall --agent chatgpt` removes the staged bundle; remove the
connector or plugin inside ChatGPT yourself. TraceDecay cannot perform or
verify that step.
