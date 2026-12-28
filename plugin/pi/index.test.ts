import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import tracedecayExtension, { lifecyclePayload } from "./index.ts";

test("Pi lifecycle observations keep the session and location but exclude agent messages", () => {
  const start = lifecyclePayload("session_start", "session-1", "/checkout", "startup");
  const end = lifecyclePayload("agent_end", "session-1", "/checkout");
  assert.notEqual(start.id, end.id);
  assert.deepEqual(start, {
    hook_event_name: "session_start", id: start.id, cwd: "/checkout", session_id: "session-1", reason: "startup",
  });
  assert.deepEqual(end, {
    hook_event_name: "agent_end", id: end.id, cwd: "/checkout", session_id: "session-1",
  });
});

test("Pi starts without a working command and says why there are no tools", () => {
  const { PATH } = process.env, handlers: (() => unknown)[] = [], tools: string[] = [];
  process.env.PATH = import.meta.dirname;
  try {
    tracedecayExtension({
      on: (event: string, handler: () => unknown) => { if (event === "session_start") handlers.push(handler); },
      registerTool: ({ name }: { name: string }) => tools.push(name),
      registerCommand: () => {},
    } as unknown as Parameters<typeof tracedecayExtension>[0]);
  } finally {
    process.env.PATH = PATH;
  }
  assert.deepEqual(tools, []);
  assert.throws(() => handlers.at(-1)!(), /TraceDecay offers no tools, because `tracedecay --list-operations` failed/);
});

test("Pi says how a command ended and keeps what it printed", { skip: process.platform === "win32" }, async () => {
  const { PATH, TRACEDECAY_HOOK_HISTORY } = process.env, bin = mkdtempSync(join(tmpdir(), "td-pi-"));
  const handlers = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  let status!: (args: string, context: unknown) => Promise<void>;
  const command = (script: string) =>
    writeFileSync(join(bin, "tracedecay"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const context = { cwd: bin, sessionManager: { getSessionId: () => "private-session" } };
  const message = (message: string) => ({ name: "Error", message });
  command("exit 1");
  process.env.PATH = [bin, PATH].join(delimiter);
  process.env.TRACEDECAY_HOOK_HISTORY = join(bin, "history.sqlite");
  try {
    tracedecayExtension({
      on: (event: string, handler: (event: unknown, context: unknown) => Promise<void>) => handlers.set(event, handler),
      registerTool: () => {},
      registerCommand: (_name: string, { handler }: { handler: typeof status }) => { status = handler; },
    } as unknown as Parameters<typeof tracedecayExtension>[0]);
    const deliver = () => handlers.get("agent_end")!({}, context);

    for (const signal of ["KILL", "TERM"]) {
      command(`cat >/dev/null; kill -${signal} $$`);
      await assert.rejects(deliver(), message(`TraceDecay unavailable: SIG${signal}`));
    }
    command("cat >/dev/null; exit 7");
    await assert.rejects(deliver(), message("TraceDecay unavailable: exit code 7"));
    command("cat >/dev/null; echo partial; kill -KILL $$");
    await assert.rejects(deliver(), message("partial"));
    command("cat >/dev/null; echo partial; echo reason >&2; exit 1");
    await assert.rejects(deliver(), message("reason"));

    // Cancelling kills the command too. That is neither a crash nor a timeout.
    command("exec sleep 60");
    const cancel = new AbortController(), cancelled = status("", { ...context, signal: cancel.signal });
    cancel.abort();
    await assert.rejects(cancelled, message("TraceDecay unavailable: ABORT_ERR"));

    rmSync(join(bin, "tracedecay"));
    process.env.PATH = bin;
    await assert.rejects(deliver(), message("TraceDecay unavailable: ENOENT"));
  } finally {
    process.env.PATH = PATH;
    if (TRACEDECAY_HOOK_HISTORY === undefined) delete process.env.TRACEDECAY_HOOK_HISTORY;
    else process.env.TRACEDECAY_HOOK_HISTORY = TRACEDECAY_HOOK_HISTORY;
    rmSync(bin, { recursive: true, force: true });
  }
});
