#!/usr/bin/env node

// Fails when a shipped skill, agent, command, rule, README or host manifest
// names a TraceDecay tool, operation, option or command that does not exist.
// The allowed names come from the running application: MCP tools/list,
// --list-operations and the Pi extension's registrations. Needs the root's
// `effect` package. It does not need the native addon.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const standalone = path.join(repository, "plugin/t3/standalone.mjs");
const PI = "plugin/pi/";

function listMcpTools(directory) {
  const checkout = path.join(directory, "checkout");
  execFileSync("git", ["init", "-q", checkout]);
  const messages = [
    { id: 1, method: "initialize", params: {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agent-guidance", version: "1" },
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

async function listPiTools(directory) {
  const command = path.join(directory, "tracedecay");
  writeFileSync(command, `#!/bin/sh\nexec '${process.execPath}' '${standalone}' "$@"\n`);
  chmodSync(command, 0o755);
  const names = [];
  const { default: extension } = await import(pathToFileURL(path.join(repository, PI, "index.ts")));
  const previous = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${previous}`;
  try {
    extension({ on() {}, registerCommand() {}, registerTool: ({ name }) => names.push(name) });
  } finally {
    process.env.PATH = previous;
  }
  return names;
}

function schemaWords(value, words = new Set()) {
  if (typeof value === "string") words.add(value);
  else if (Array.isArray(value)) value.forEach((item) => schemaWords(item, words));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      words.add(key);
      schemaWords(item, words);
    }
  }
  return words;
}

function requestOperations(schema, names = new Set()) {
  if (!schema || typeof schema !== "object") return names;
  const operation = schema.properties?.operation;
  for (const name of [operation?.const, ...(operation?.enum ?? [])]) if (name) names.add(name);
  for (const item of Object.values(schema)) requestOperations(item, names);
  return names;
}

export async function applicationSurface() {
  const directory = mkdtempSync(path.join(tmpdir(), "agent-guidance-"));
  try {
    const cli = JSON.parse(execFileSync(process.execPath, [standalone, "--list-operations"], { encoding: "utf8" }));
    const tools = listMcpTools(directory);
    const piTools = await listPiTools(directory);
    const surface = {
      tools: new Set(tools.map(({ name }) => name)),
      piTools: new Set(piTools),
      flags: new Set([...cli.operations, ...cli.options].map(({ flag }) => flag).filter(Boolean)),
      operations: requestOperations([cli, tools]),
      words: schemaWords([cli.operations.map(({ inputSchema }) => inputSchema), tools]),
    };
    for (const [kind, names] of Object.entries(surface)) {
      if (names.size === 0) throw new Error(`The application listed no ${kind}.`);
    }
    return surface;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const isCheckout = (word) => /^["']?(?:\.|<|\$|\/)/.test(word);

export function unknownNames(file, text, surface) {
  const found = [];
  const report = (index, name) => found.push({ file, line: text.slice(0, index).split("\n").length, name });
  const tools = file.startsWith(PI) ? surface.piTools : surface.tools;

  // Host prefixes such as mcp__plugin_tracedecay_graph__ precede the same name.
  for (const match of text.matchAll(/(?<![A-Za-z0-9])tracedecay_(?!_|graph__)[a-z0-9_]*[a-z0-9]/g)) {
    if (!tools.has(match[0])) report(match.index, match[0]);
  }
  // Retired tools were also written without their prefix, such as `pr_context`.
  // READMEs use the same form for the hosts' own event fields.
  if (!path.basename(file).startsWith("README")) {
    for (const match of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
      const name = match[1];
      if (!name.startsWith("tracedecay_") && !surface.words.has(name)) report(match.index, name);
    }
  }
  for (const match of text.matchAll(/"operation"\s*:\s*"([^"]*)"|\boperations? `([^`]*)`/g)) {
    const name = match[1] ?? match[2];
    if (!surface.operations.has(name)) report(match.index, `operation ${name}`);
  }

  // Shell commands, up to the end of the span, line, pipe or redirect. JSON
  // argument arrays are rewritten to the same form first, at the same length.
  const commands = text
    .replace(/"command":\s*"tracedecay",\s*"args":\s*\[[^\]]*\]|\["tracedecay",[^\]]*\]/g, (array) => {
      const words = [...array.matchAll(/"([^"]*)"/g)].map(([, word]) => word)
        .filter((word) => word !== "command" && word !== "args").join(" ");
      return words.padEnd(array.length);
    })
    .replace(/\\\n/g, "  ");
  for (const match of commands.matchAll(/(?<![\w/.@-])tracedecay[ \t]+([^\s`|]+)([^\n`|]*)/g)) {
    const [, first, rest] = match;
    if (!first.startsWith("--") && !isCheckout(first)) report(match.index, `tracedecay ${first}`);
    // Quoted arguments are data, not options.
    const bare = `${first}${rest}`.replace(/'[^']*'/g, "");
    for (const [flag] of bare.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) {
      if (!surface.flags.has(flag)) report(match.index, `tracedecay ${flag}`);
    }
  }
  return found;
}

// plugin/t3 documents the application itself, including retired names. The
// Cursor extension is a separate package with its own tests.
export function shippedGuidance(root) {
  return execFileSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    "plugin", ":!plugin/t3", ":!plugin/cursor-native-extension"], { encoding: "utf8" })
    .split("\0")
    // A file deleted but not yet staged is still in the index.
    .filter((file) => /\.(?:md|mdc|json)$/.test(file) && existsSync(path.join(root, file)));
}

export function checkGuidance(root, surface) {
  return shippedGuidance(root).flatMap((file) =>
    unknownNames(file, readFileSync(path.join(root, file), "utf8"), surface));
}

if (import.meta.main) {
  const root = path.resolve(process.argv[2] ?? repository);
  const files = shippedGuidance(root);
  if (!files.some((file) => file.endsWith("SKILL.md"))) {
    console.error(`check-agent-guidance: no skills found under ${root}/plugin`);
    process.exit(2);
  }
  const surface = await applicationSurface();
  const violations = checkGuidance(root, surface);
  for (const { file, line, name } of violations) console.log(`${file}:${line}: ${name}`);
  if (violations.length > 0) {
    console.error(`check-agent-guidance: ${violations.length} name(s) the application does not provide. ` +
      `MCP tools: ${[...surface.tools].join(", ")}. Run tracedecay --help for the commands.`);
    process.exit(1);
  }
  console.log(`check-agent-guidance: ${files.length} files name only tools and commands the application provides`);
}
