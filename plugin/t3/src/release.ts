import type { FeaturePluginRelease } from '@t3tools/plugin-api/feature-release';
import { featureHostCompatibility } from '@t3tools/plugin-api/feature-sharing';
import { identity, readSquad } from './schema.ts';

export const collection = {
  localId: 'execution', schemaVersion: 1, minimumReaderVersion: 1, migrations: [],
} as const;
export const worker = {
  localId: 'project', version: 1, evidence: { version: '2' },
  restart: { attempts: 3, delayMs: 500 },
} as const;

export function traceDecayRelease(nodeEntry: string, webEntry: string): FeaturePluginRelease {
  return {
    ...identity, ...featureHostCompatibility, format: 29,
    evidence: { version: '3' },
    projectWorkers: [worker], projectStorage: [collection],
    operations: [{ localId: readSquad.localId, version: readSquad.version, scope: 'project', access: 'read' }],
    contributions: [
      { kind: 'workspace.panel', localId: 'agents', title: 'TraceDecay Agents', order: 30 },
      { kind: 'navigation.page', localId: 'squad', title: 'TraceDecay Squad', order: 30 },
    ],
    artifacts: {
      node: { entry: nodeEntry, expose: './feature' },
      web: { entry: webEntry, expose: './ui' },
    },
  };
}
