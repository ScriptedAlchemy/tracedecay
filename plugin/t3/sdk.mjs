import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// A feature SDK supplies the host's public imports and artifact packager. Keep
// source-checkout builds usable for development against earlier host releases.
export async function featureSdk(root) {
  const directory = resolve(root);
  const descriptor = await readFile(join(directory, 'feature-sdk.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (descriptor === undefined) {
    const parent = existsSync(join(directory, 'examples/plugin-thread-context/package.json'))
      ? 'examples' : 'packages';
    return {
      modules: join(directory, parent, 'plugin-thread-context/node_modules'),
      staging: pathToFileURL(join(directory, 'scripts/lib/plugin-artifact-staging.ts')),
      artifacts: pathToFileURL(join(directory, 'apps/server/src/plugins/artifactFiles.ts')),
    };
  }
  const sdk = JSON.parse(descriptor);
  if (sdk?.format !== 1 || sdk.hostApiVersion !== '1' || sdk.platform !== process.platform || sdk.arch !== process.arch)
    throw new Error('Incompatible T3 feature SDK format, host API or build platform.');
  const modules = join(directory, 'node_modules');
  for (const name of ['effect', 'react']) {
    const pkg = JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8'));
    if (pkg.name !== name || !pkg.version || pkg.version !== sdk[name + 'Version'])
      throw new Error('Incompatible T3 feature SDK dependency: ' + name);
  }
  const staging = pathToFileURL(join(directory, 'staging.mjs'));
  return { modules, staging, artifacts: staging };
}
