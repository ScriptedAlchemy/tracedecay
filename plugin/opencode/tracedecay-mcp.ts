import type { Plugin } from "@opencode/plugin"

export const TraceDecayMcpPlugin: Plugin.Plugin = {
  id: "tracedecay-mcp",
  async setup(ctx) {
    await ctx.mcp.transform((editor) => {
      editor.set("tracedecay", {
        type: "local",
        command: ["tracedecay", ctx.location.directory, "--mcp"],
        environment: { TRACEDECAY_MCP_ANSWERS: "text" },
      })
    })
  },
}

export default TraceDecayMcpPlugin
