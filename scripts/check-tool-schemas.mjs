#!/usr/bin/env node

// Fails when a host would drop a tool that TraceDecay publishes, or hide its arguments.
// It reads the tools of the running MCP server and the tools that the Pi extension registers.
// plugin/t3/test/providers/servedToolSchemas.test.ts applies the same rule to the tools T3 serves for the plugin.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { listMcpTools, listPiTools } from "./published-tools.mjs";

// Pi sends a Claude model these root keywords and drops the rest, so a tool that needs another one arrives without it.
// Claude Code leaves out a tool with a combinator there, and every tool of the server if one root is not an object.
const rootKeywords = new Set(["$schema", "$defs", "type", "properties", "required", "additionalProperties"]);

/** Why a host would not offer a tool with this input schema as written. */
export function schemaProblems(inputSchema) {
  const problems = [];
  if (inputSchema?.type !== "object") problems.push(`its root type is ${JSON.stringify(inputSchema?.type)}, not "object"`);
  for (const keyword of Object.keys(inputSchema ?? {})) {
    if (!rootKeywords.has(keyword)) problems.push(`its root has ${keyword}`);
  }
  // The Anthropic API refuses any other property name.
  for (const name of Object.keys(inputSchema?.properties ?? {})) {
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) problems.push(`it has the property name ${JSON.stringify(name)}`);
  }
  return problems;
}

if (import.meta.main) {
  const directory = mkdtempSync(path.join(tmpdir(), "tool-schemas-"));
  let published;
  try {
    published = { "the MCP server": listMcpTools(directory), Pi: await listPiTools(directory) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  let failed = false;
  for (const [publisher, tools] of Object.entries(published)) {
    if (!tools.length) throw new Error(`Read no tools from ${publisher}.`);
    for (const { name, inputSchema } of tools) {
      for (const problem of schemaProblems(inputSchema)) {
        failed = true;
        console.error(`${name} from ${publisher}: ${problem}. Publish a plain object and refuse the rest when a call arrives.`);
      }
    }
  }
  if (failed) process.exit(1);
  console.log(`check-tool-schemas: hosts accept ${Object.entries(published)
    .map(([publisher, tools]) => `${tools.length} tools from ${publisher}`).join(" and ")}`);
}
