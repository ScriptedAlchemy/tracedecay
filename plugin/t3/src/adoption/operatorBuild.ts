import { createRslib } from '@rslib/core';
import { pluginModuleFederation } from '@module-federation/rsbuild-plugin';
import { featureNodeShareKeys } from '@t3tools/plugin-api/feature-sharing';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { producerShares } from '../../federation.shared.config.ts';

const output = process.argv[2];
if (!output || process.argv.length !== 3) throw new Error('Specify an existing disposable working directory.');
const root = fileURLToPath(new URL('../../', import.meta.url));
const builder = await createRslib({ cwd: root, config: {
  source: { entry: {} },
  lib: [{ format: 'mf', dts: false, output: {
    target: 'node', assetPrefix: 'auto', cleanDistPath: false,
    distPath: { root: join(realpathSync(output), 'adoption-node') }, autoExternal: false,
  }, tools: { rspack: { externalsType: 'commonjs' } } }],
  plugins: [pluginModuleFederation({
    name: 'tracedecay_adoption_maintenance', filename: 'remoteEntry.js', dts: false,
    exposes: { './feature': './src/adoption/operatorEntry.ts' }, shared: producerShares(featureNodeShareKeys),
  }, { target: 'node' })],
} });
await builder.build();
