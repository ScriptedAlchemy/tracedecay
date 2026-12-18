import { describe, expect, it } from "vitest";

import {
  createClient,
  TraceDecayAbortError,
  type TraceDecayClient,
} from "../src/client";

const connection = {
  baseUrl: "http://127.0.0.1:1",
  projectId: "project.sdk",
  token: "isolated-test-token",
};

const httpRequests: ReadonlyArray<readonly [
  string,
  (client: TraceDecayClient, signal: AbortSignal) => Promise<unknown>,
]> = [
  ["operation", (client, signal) => client.operations.application_workflows({}, { signal })],
  ["cancellation", (client, signal) => client.cancelOperation("request.operation", { signal })],
  ["stream", (client, signal) => client.streamOperation("request.operation", { signal }).next()],
];

describe("caller cancellation before admission", () => {
  it.each(httpRequests)("refuses an aborted %s before sending the request", async (_name, request) => {
    const reason = "caller stopped before admission";
    const controller = new AbortController();
    controller.abort(reason);

    const failure = await request(createClient(connection), controller.signal)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TraceDecayAbortError);
    expect((failure as TraceDecayAbortError).cause).toBe(reason);
  });

  it("refuses an aborted MCP operation before invoking its adapter", async () => {
    const reason = new Error("caller stopped before adapter admission");
    const controller = new AbortController();
    controller.abort(reason);
    let calls = 0;
    const client = createClient({
      ...connection,
      mcp: {
        async callTool() {
          calls += 1;
          throw new Error("an already-aborted operation reached the adapter");
        },
      },
    });

    const failure = await client.operations.node(
      { node_id: "occurrence.sdk.request" },
      { signal: controller.signal },
    ).catch((error: unknown) => error);

    expect(calls).toBe(0);
    expect(failure).toBeInstanceOf(TraceDecayAbortError);
    expect((failure as TraceDecayAbortError).cause).toBe(reason);
  });
});
