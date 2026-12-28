import { execFile, execFileSync, type ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

const commands = new Map([
  ["--project-code", "tracedecay_project_code"],
  ["--source", "tracedecay_code_source"],
  ["--source-range", "tracedecay_source_range"],
  ["--survey", "tracedecay_survey"],
]);

// Without output, the signal or code is all that is known. The error's own message holds the arguments.
function silentFailure({ signal, code }: ExecFileException): string {
  return `TraceDecay unavailable: ${signal ?? (typeof code === "number" ? `exit code ${code}` : code)}`;
}

function run(cwd: string, args: string[], signal?: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    const child = execFile("tracedecay", [cwd, ...args], {
      cwd, signal, timeout: input === undefined ? 120_000 : 10_000, maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error((stderr || stdout).trim() || silentFailure(error)));
      else if (inputError) reject(inputError);
      else resolve(stdout.trim());
    });
    // A command that ends early also breaks this pipe. How it ended says more, so wait for that.
    child.stdin?.on("error", (error) => { inputError = error; });
    child.stdin?.end(input);
  });
}

export function lifecyclePayload(
  event: "session_start" | "agent_end", sessionId: string, cwd: string, reason?: string,
) {
  return {
    hook_event_name: event,
    id: randomUUID(),
    session_id: sessionId,
    cwd,
    ...(reason === undefined ? {} : { reason }),
  };
}

async function observe(payload: ReturnType<typeof lifecyclePayload>) {
  if (!process.env.TRACEDECAY_HOOK_HISTORY) return;
  await run(payload.cwd, ["--hook", "pi"], undefined, JSON.stringify(payload));
}

// The Rust CLI's extension has no tool name in common with this one, so Pi loads
// both without a conflict. Its skill also replaces the packaged one. Reporting this
// from an event leaves Pi usable; an error while loading would stop Pi.
function reportOtherInstallation(pi: ExtensionAPI) {
  const root = realpathSync(dirname(fileURLToPath(import.meta.url))) + sep;
  const stale = pi.getCommands()
    .filter(({ name, source }) => (source === "extension" && name === "tracedecay-sync")
      || (source === "skill" && name === "skill:tracedecay-cli"))
    .map(({ sourceInfo }) => sourceInfo.path)
    .filter((path) => !realpathSync(path).startsWith(root));
  if (stale.length) {
    throw new Error(`Pi still loads TraceDecay files from another installation: ${stale.join(", ")}. `
      + "Remove them and restart Pi.");
  }
}

// Without a working command there are no tools to offer, but Pi must still start and say why.
function listOperations(pi: ExtensionAPI): { flag: string; summary: string; inputSchema: unknown }[] {
  try {
    return JSON.parse(execFileSync("tracedecay", ["--list-operations"], { encoding: "utf8", timeout: 10_000 })).operations;
  } catch (cause) {
    pi.on("session_start", () => {
      throw new Error("TraceDecay offers no tools, because `tracedecay --list-operations` failed. "
        + "Check that the command works on this PATH, then restart Pi.", { cause });
    });
    return [];
  }
}

export default function tracedecayExtension(pi: ExtensionAPI) {
  pi.on("session_start", () => reportOtherInstallation(pi));
  pi.on("session_start", (event, ctx) =>
    observe(lifecyclePayload("session_start", ctx.sessionManager.getSessionId(), ctx.cwd, event.reason)));
  pi.on("agent_end", (_event, ctx) =>
    observe(lifecyclePayload("agent_end", ctx.sessionManager.getSessionId(), ctx.cwd)));

  for (const { flag, summary, inputSchema } of listOperations(pi)) {
    const name = commands.get(flag);
    if (!name) continue;
    pi.registerTool({
      name,
      label: name.replaceAll("_", " "),
      description: summary,
      parameters: inputSchema as ToolDefinition["parameters"],
      async execute(_id, params, signal, _update, ctx) {
        const text = await run(ctx.cwd, [flag, JSON.stringify(params)], signal);
        return { content: [{ type: "text" as const, text }], details: { tool: name } };
      },
    });
  }

  pi.registerCommand("tracedecay", {
    description: "Show the current checkout's code graph status",
    handler: async (_args, ctx) => {
      const status = await run(ctx.cwd, ["--project-code", '{"operation":"status"}'], ctx.signal);
      ctx.ui.notify(status, "info");
    },
  });
}
