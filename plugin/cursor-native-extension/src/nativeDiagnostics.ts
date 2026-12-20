import type { LanguageClientOptions } from "vscode-languageclient/node";

const PACKAGED_TRACEDECAY_BINARY = "__TRACEDECAY_BIN__";

export function nativeDiagnosticsDocumentSelector(
  workspaceUri: string,
): NonNullable<LanguageClientOptions["documentSelector"]> {
  return [
    {
      scheme: "file",
      pattern: {
        baseUri: workspaceUri,
        pattern: "**/*",
      },
    },
  ];
}

export type NativeWorkspaceAdmission<Root> =
  | { state: "supported"; root: Root }
  | {
      state: "unavailable";
      reason: "workspace_untrusted" | "workspace_root_count";
      expectedRootCount: 1;
      actualRootCount: number;
    };

export function admitNativeWorkspace<Root>(
  trusted: boolean,
  roots: readonly Root[],
): NativeWorkspaceAdmission<Root> {
  if (!trusted) {
    return {
      state: "unavailable",
      reason: "workspace_untrusted",
      expectedRootCount: 1,
      actualRootCount: roots.length,
    };
  }
  if (roots.length !== 1) {
    return {
      state: "unavailable",
      reason: "workspace_root_count",
      expectedRootCount: 1,
      actualRootCount: roots.length,
    };
  }
  return { state: "supported", root: roots[0]! };
}

export function resolveInstalledTraceDecayBinary(
  configuredBinary: string | undefined,
  environmentBinary: string | undefined,
  packagedBinary = PACKAGED_TRACEDECAY_BINARY,
): string {
  for (const candidate of [
    configuredBinary,
    environmentBinary,
    packagedBinary.startsWith("__TRACEDECAY_") ? undefined : packagedBinary,
  ]) {
    const binary = candidate?.trim();
    if (binary !== undefined && binary.length > 0) {
      return binary;
    }
  }
  return "tracedecay";
}
