import assert from "node:assert/strict";
import { test } from "node:test";
import { lifecyclePayload } from "./index.ts";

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
