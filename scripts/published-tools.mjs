// The tools that the running application offers a model, as each host receives them.
// Needs the root's `effect` package. It does not need the native addon.

import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const standalone = path.join(repository, "plugin/t3/standalone.ts");

/** Every tool of the standalone MCP server. `directory` is an empty scratch directory. */
export function listMcpTools(directory) {
  const checkout = path.join(directory, "checkout");
  execFileSync("git", ["init", "-q", checkout]);
  const messages = [
    { id: 1, method: "initialize", params: {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "published-tools", version: "1" },
    } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
  ];
  // The server exposes its history tools only with --history.
  const output = execFileSync(process.execPath,
    [standalone, checkout, "--mcp", "--history", path.join(directory, "history.sqlite")], {
      encoding: "utf8", timeout: 60_000,
      input: messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""),
    });
  const reply = output.trim().split("\n").map((line) => JSON.parse(line)).find(({ id }) => id === 2);
  return reply.result.tools;
}

/** Every tool that the Pi extension registers, with its schema under the same name as in MCP. */
export async function listPiTools(directory) {
  const command = path.join(directory, "tracedecay");
  writeFileSync(command, `#!/bin/sh\nexec '${process.execPath}' '${standalone}' "$@"\n`);
  chmodSync(command, 0o755);
  const tools = [];
  const { default: extension } = await import(pathToFileURL(path.join(repository, "plugin/pi/index.ts")));
  const previous = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${previous}`;
  try {
    extension({ on() {}, registerCommand() {}, registerTool: ({ name, parameters }) => tools.push({ name, inputSchema: parameters }) });
  } finally {
    process.env.PATH = previous;
  }
  return tools;
}
