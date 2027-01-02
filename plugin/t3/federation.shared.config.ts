import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeFeatureProducerShares } from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

const resolve = (request: string) => fileURLToPath(import.meta.resolve(request));

const sdkPackages = path.dirname(realpathSync(path.join(import.meta.dirname, "node_modules/@t3tools/plugin-api"))) + path.sep;

// Path-based IDs and unminified federation imports otherwise embed the SDK install directory.
// Rspack numbers chunks by the absolute path of their first module. A chunk with both SDK and
// plugin code would be numbered by where the SDK is installed, so SDK code has chunks of its own.
export const remoteOptimization = {
  moduleIds: "natural",
  chunkIds: "natural",
  splitChunks: { cacheGroups: { sdk: {
    chunks: "async", enforce: true, priority: 10,
    test: (module: { nameForCondition(): string | null | undefined }) => module.nameForCondition()?.startsWith(sdkPackages) ?? false,
  } } },
} as const;
type Shares = ReturnType<typeof makeFeatureProducerShares>;

function contractSharing() {
  // Earlier SDKs import only the root contract share and do not export this helper.
  let path: string;
  try {
    path = resolve("@t3tools/plugin-api/contracts-sharing");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return;
    throw error;
  }
  const sdk: { shareContractSubpaths: (shares: Shares, resolve: (key: string) => string) => Shares } =
    createRequire(import.meta.url)(path);
  return sdk.shareContractSubpaths;
}

const shareContractSubpaths = contractSharing();

export function producerShares(keys: ReadonlyArray<string>) {
  const shares = makeFeatureProducerShares(keys, EffectModules, resolve);
  return shareContractSubpaths ? shareContractSubpaths(shares, resolve) : shares;
}
