import * as vscode from "vscode";
import { LanguageClient } from "vscode-languageclient/node";

import {
  admitNativeWorkspace,
  nativeDiagnosticsDocumentSelector,
  resolveInstalledTraceDecayBinary,
} from "./nativeDiagnostics.js";

let activeController: CursorLanguageController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (!isCursorDesktop()) {
    return;
  }

  const controller = new CursorLanguageController();
  activeController = controller;
  context.subscriptions.push(controller);
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void controller.reconcile();
    }),
  );
  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void controller.reconcile();
    }),
  );

  await controller.reconcile();
}

export async function deactivate(): Promise<void> {
  await activeController?.stop();
  activeController = undefined;
}

class CursorLanguageController implements vscode.Disposable {
  private disposed = false;
  private queue: Promise<void> = Promise.resolve();
  private session: LanguageClient | undefined;

  public reconcile(): Promise<void> {
    return this.enqueue(async () => {
      await this.stopSession();

      if (this.disposed) {
        return;
      }

      const admission = admitNativeWorkspace(
        vscode.workspace.isTrusted,
        vscode.workspace.workspaceFolders ?? [],
      );
      if (admission.state === "unavailable") {
        if (admission.reason === "workspace_root_count") {
          void vscode.window.showWarningMessage(
            "TraceDecay language features require exactly one workspace folder; multi-root workspaces are not supported yet.",
          );
        }
        return;
      }

      try {
        this.session = await startLanguageClient(admission.root);
      } catch (error) {
        void vscode.window.showWarningMessage(
          `TraceDecay language features could not start: ${String(error)}`,
        );
      }
    });
  }

  public stop(): Promise<void> {
    this.disposed = true;
    return this.enqueue(() => this.stopSession());
  }

  // A client that fails to stop is finished all the same. The next folder must still get its own.
  private async stopSession(): Promise<void> {
    const { session } = this;
    this.session = undefined;
    try {
      await session?.stop();
    } catch (error) {
      console.error("TraceDecay language server did not stop cleanly", error);
    }
  }

  public dispose(): void {
    void this.stop();
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    this.queue = this.queue.catch(() => undefined).then(operation);
    return this.queue;
  }
}

async function startLanguageClient(workspaceFolder: vscode.WorkspaceFolder) {
  const directory = workspaceFolder.uri.fsPath;
  const client = new LanguageClient(
    "tracedecayCursorNative",
    "TraceDecay",
    { command: resolveTraceDecayBinary(), args: [directory, "--lsp"], options: { cwd: directory } },
    {
      documentSelector: nativeDiagnosticsDocumentSelector(workspaceFolder.uri.toString()),
      workspaceFolder,
    },
  );
  await client.start();
  return client;
}

function isCursorDesktop(): boolean {
  return vscode.env.appName.toLocaleLowerCase().includes("cursor");
}

function resolveTraceDecayBinary(): string {
  const configured = vscode.workspace
    .getConfiguration("tracedecay")
    .get<string>("binaryPath")
    ?.trim();
  return resolveInstalledTraceDecayBinary(configured, process.env.TRACEDECAY_BIN);
}
