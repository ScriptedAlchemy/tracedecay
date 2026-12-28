import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// The current checkout and portable SDK supply the same public imports and artifact packager.
export async function featureSdk(root) {
  const directory = resolve(root);
  const descriptor = await readFile(join(directory, 'feature-sdk.json'), 'utf8').catch(error => {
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
  const { currentFeatureSdkTarget, featureSdkTargetProblem } =
    await import(pathToFileURL(join(directory, 'feature-sdk-target.mjs')));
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
