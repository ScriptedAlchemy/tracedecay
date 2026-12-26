import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

interface Host {
  folders: { uri: { fsPath: string } }[];
  running: string[];
  failStop: boolean;
  foldersChanged?: () => void;
}
const host: Host = { folders: [{ uri: { fsPath: "/orchard" } }], running: [], failStop: false };
Object.assign(globalThis, { cursorTestHost: host });

// Only Cursor supplies `vscode`. This client keeps the bundled client's rule: a failed stop still ends it.
const modules: Record<string, string> = {
  vscode: `
    const host = globalThis.cursorTestHost, nothing = { dispose() {} };
    export const env = { appName: "Cursor" };
    export const window = { showWarningMessage() {} };
    export const workspace = {
      isTrusted: true,
      get workspaceFolders() { return host.folders; },
      getConfiguration: () => ({ get: () => "" }),
      onDidChangeWorkspaceFolders(listener) { host.foldersChanged = listener; return nothing; },
      onDidGrantWorkspaceTrust: () => nothing,
    };`,
  "vscode-languageclient/node": `
    const host = globalThis.cursorTestHost;
    export class LanguageClient {
      constructor(id, name, server) { this.directory = server.args[0]; }
      async start() { host.running.push(this.directory); }
      async stop() {
        host.running = host.running.filter(directory => directory !== this.directory);
        if (host.failStop) throw new Error("Stopping the server timed out");
      }
    }`,
};
registerHooks({
  resolve: (specifier, context, next) => specifier in modules
    ? { url: "cursor-test:" + specifier, format: "module", shortCircuit: true } : next(specifier, context),
  load: (url, context, next) => url.startsWith("cursor-test:")
    ? { source: modules[url.slice("cursor-test:".length)]!, format: "module", shortCircuit: true } : next(url, context),
});

test("serves the new folder when the old server does not stop cleanly", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const { activate, deactivate } = await import("../src/extension.js");
  await activate({ subscriptions: [] } as never);
  assert.deepEqual(host.running, ["/orchard"]);

  host.failStop = true;
  host.folders = [{ uri: { fsPath: "/harbor" } }];
  host.foldersChanged!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(host.running, ["/harbor"]);
  assert.equal(logged.mock.callCount(), 1);

  await deactivate();
  assert.deepEqual(host.running, []);
});
