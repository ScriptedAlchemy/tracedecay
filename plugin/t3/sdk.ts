import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';

type Environment = Readonly<Record<string, string | undefined>>;
type Artifact = { readonly pluginId: string; readonly releaseId: string; readonly descriptorSha256: string; readonly inventorySha256: string };
/** What the host's `plugin-artifact-staging.ts` does for a package. A checkout and the portable SDK keep it in different places. */
export type ArtifactStaging = {
  pluginArtifactLock(release: FeaturePluginRelease, inventorySha256: string): { readonly plugins: readonly Artifact[] };
  preparePluginArtifacts(input: {
    readonly release: FeaturePluginRelease; readonly files: string; readonly store: string; readonly targets: Readonly<Record<string, string>>;
    readonly platforms: readonly string[]; readonly architectures: readonly string[];
  }): Promise<{ readonly release: FeaturePluginRelease; readonly lock: { readonly plugins: readonly [Artifact, ...Artifact[]] } }>;
  stageInstalledPluginWebArtifacts(publicRoot: string, environment: Environment, platform: string, architecture: string): Promise<void>;
  stageInstalledPluginStore(destination: string, environment: Environment, platform: string, architecture: string): Promise<void>;
};
/** The host's store of artifacts. It copies what it lacks from a seed that can be read-only. */
export type ArtifactStore = {
  ArtifactFiles: new (root: string, lock: unknown, platform: string, architecture: string, seed?: string) => {
    acquire(release: FeaturePluginRelease): Promise<{ readonly inventory: {
      readonly platforms: readonly string[]; readonly architectures: readonly string[];
      readonly targets: { readonly node: string; readonly web?: string; readonly resources: string };
    } }>;
    resourceRoot(release: FeaturePluginRelease): string;
    stageWeb(release: FeaturePluginRelease, publicRoot: string): Promise<void>;
    close(): Promise<void>;
  };
};

/** The module that a portable SDK brings to say which machine it was built for. */
type SdkTarget = {
  currentFeatureSdkTarget(process: NodeJS.Process): unknown;
  /** Why this machine cannot use the SDK. */
  featureSdkTargetProblem(sdk: unknown, target: unknown): string | undefined;
};

// The current checkout and portable SDK supply the same public imports and artifact packager.
export async function featureSdk(root: string) {
  const directory = resolve(root);
  const descriptor = await readFile(join(directory, 'feature-sdk.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (descriptor === undefined) {
    return {
      modules: join(directory, 'examples/plugin-thread-context/node_modules'),
      shared: join(directory, 'packages/shared'),
      staging: pathToFileURL(join(directory, 'scripts/lib/plugin-artifact-staging.ts')),
      artifacts: pathToFileURL(join(directory, 'apps/server/src/plugins/artifactFiles.ts')),
    };
  }
  const sdk = JSON.parse(descriptor);
  if (sdk?.format !== 1 || sdk.hostApiVersion !== '1')
    throw new Error('Incompatible T3 feature SDK format or host API.');
  const { currentFeatureSdkTarget, featureSdkTargetProblem }: SdkTarget =
    await import(pathToFileURL(join(directory, 'feature-sdk-target.mjs')).href);
  const problem = featureSdkTargetProblem(sdk, currentFeatureSdkTarget(process));
  if (problem) throw new Error(problem);
  const modules = join(directory, 'node_modules');
  for (const name of ['effect', 'react']) {
    const pkg = JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8'));
    if (pkg.name !== name || !pkg.version || pkg.version !== sdk[name + 'Version'])
      throw new Error('Incompatible T3 feature SDK dependency: ' + name);
  }
  const staging = pathToFileURL(join(directory, 'staging.mjs'));
  return { modules, shared: join(modules, '@t3tools/shared'), staging, artifacts: staging };
}
