import * as NodeURL from "node:url";

import { featureShareConfig } from "@t3tools/plugin-api/feature-sharing";

// Path-based IDs and unminified federation imports otherwise embed the SDK install directory.
export const remoteOptimization = { moduleIds: "natural", chunkIds: "natural" } as const;

export const producerShares = (keys: ReadonlyArray<string>) =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const config = { ...featureShareConfig(key), shareKey: key, import: false as const };
      if (key.endsWith("/")) return [[key, config]];
      return [
        [key, config],
        [NodeURL.fileURLToPath(import.meta.resolve(key)), config],
      ];
    }),
  );
