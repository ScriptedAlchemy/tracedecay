import * as NodeURL from "node:url";

import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

// Path-based IDs and unminified federation imports otherwise embed the SDK install directory.
export const remoteOptimization = { moduleIds: "natural", chunkIds: "natural" } as const;

export function producerShares(keys: ReadonlyArray<string>) {
  const requests = new Set(keys);
  // Federation 2.9.4 matches prefixes in the compiler, but its manifest reads
  // singleton and requiredVersion by exact name. Include the host namespaces.
  if (requests.has("effect/")) {
    requests.add("effect/package.json");
    for (const [name, value] of Object.entries(EffectModules)) {
      if (typeof value === "object" && value !== null) requests.add(`effect/${name}`);
    }
  }
  return Object.fromEntries(
    [...requests].flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      if (key.endsWith("/")) return [[key, config]];
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
}
