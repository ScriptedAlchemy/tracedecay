import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { makeFeatureProducerShares } from "@t3tools/plugin-api/feature-sharing";
import * as EffectModules from "effect";

// Path-based IDs and unminified federation imports otherwise embed the SDK install directory.
export const remoteOptimization = { moduleIds: "natural", chunkIds: "natural" } as const;

const resolve = (request: string) => fileURLToPath(import.meta.resolve(request));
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
