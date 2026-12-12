import { decodeFeaturePluginSelection, validateFeatureReleaseCompatibility } from '@t3tools/plugin-api/feature-release';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { traceDecayRelease } from './src/release.ts';

const [nodeEntry, webEntry] = process.argv.slice(2);
if (!nodeEntry || !webEntry) {
  throw new Error('Usage: node plugin/t3/selection.mjs <node manifest URL> <web manifest URL>');
}

const release = traceDecayRelease(nodeEntry, webEntry);
validateFeatureReleaseCompatibility(release, featureHostCompatibility);
const selection = decodeFeaturePluginSelection({ format: 1, plugins: [{ enabled: true, release }] });
process.stdout.write(JSON.stringify(selection) + '\n');
