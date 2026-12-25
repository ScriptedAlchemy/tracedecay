import assert from "node:assert/strict";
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
