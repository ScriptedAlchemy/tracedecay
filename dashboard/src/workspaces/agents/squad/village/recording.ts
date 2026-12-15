import { z } from 'zod';
import type { Operation, Program } from './program.ts';

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const text = z.string().min(1);
const probeSchema = z.strictObject({ definition: text, operation: text });
const eventSchema = probeSchema.extend({
  host: identifier,
  invocation: identifier,
  at: z.number().nonnegative(),
  state: identifier.optional(),
  asyncId: identifier.optional(),
  outcome: z.enum(['return', 'throw', 'resolve', 'reject']).optional(),
});
const recordingSchema = z.strictObject({
  format: z.literal('bramblewick.recording/1'),
  id: identifier,
  revision: text,
  analyzer: text,
  configuration: text,
  sources: z.array(z.strictObject({ path: text, digest: text })).readonly(),
  probes: z.array(probeSchema).min(1).readonly(),
  events: z.array(eventSchema).readonly(),
});

export type Recording = z.infer<typeof recordingSchema>;

// Index-only entries have no source bytes to verify or operations to probe.
export function recordingSources(program: Program) {
  const paths = new Set<string>();
  return program.files.filter(file => {
    if (paths.has(file.path)) throw new Error('Program has a duplicate source path.');
    paths.add(file.path);
    if (/^[a-f0-9]{64}$/.test(file.digest)) return true;
    if (file.digest.startsWith('git:') && (file.status === 'unsupported' || file.status === 'failed') &&
        !file.definitions.length) return false;
    throw new Error('Program is missing a SHA-256 source digest.');
  });
}

function indexOperations(program: Program) {
  const definitions = new Map<string, Map<string, Operation['kind']>>();
  for (const file of program.files) {
    for (const definition of file.definitions) {
      if (definitions.has(definition.id)) throw new Error('Program has a duplicate definition ID.');
      const operations = new Map<string, Operation['kind']>();
      for (const block of definition.blocks) {
        for (const operation of block.operations) {
          if (operations.has(operation.id)) throw new Error('Program has a duplicate operation ID in a definition.');
          operations.set(operation.id, operation.kind);
        }
      }
      definitions.set(definition.id, operations);
    }
  }
  return definitions;
}

export function indexRecording(input: unknown, program: Program) {
  const recording = recordingSchema.parse(input);
  if (recording.revision !== program.revision) throw new Error('Recording revision does not match the program.');
  if (recording.analyzer !== program.analyzer) throw new Error('Recording analyzer does not match the program.');
  if (recording.configuration !== program.configuration) throw new Error('Recording configuration does not match the program.');

  const digests = new Map(recordingSources(program).map(file => [file.path, file.digest]));
  for (const { path, digest } of recording.sources) {
    if (digests.get(path) !== digest) throw new Error('Recording source path or digest does not match the program.');
    digests.delete(path);
  }
  if (digests.size) throw new Error('Recording is missing program source digests.');

  const definitions = indexOperations(program);
  const probes = new Map<string, Set<string>>();
  for (const { definition, operation } of recording.probes) {
    if (!definitions.get(definition)?.has(operation)) throw new Error('Probe refers to an unknown definition or operation.');
    const sites = probes.get(definition) ?? new Set<string>();
    if (sites.has(operation)) throw new Error('Duplicate probe for the same operation.');
    sites.add(operation);
    probes.set(definition, sites);
  }
  const invocations = new Map<string, { definition: string; host: string }>();
  const settlements = new Map<string, 'resolve' | 'reject'>();
  let last = 0;
  for (const [index, event] of recording.events.entries()) {
    const { definition, operation, host, invocation, at, outcome, asyncId } = event;
    const label = `Recording event ${index + 1}`;
    const kind = definitions.get(definition)?.get(operation);
    if (!kind) throw new Error(`${label} refers to an unknown definition or operation.`);
    if (!probes.get(definition)?.has(operation)) throw new Error(`${label} has no declared probe.`);
    if (at < last) throw new Error(`${label} is out of time order.`);
    last = at;

    const previous = invocations.get(invocation);
    if (previous && (previous.definition !== definition || previous.host !== host)) {
      throw new Error(`${label} changes an invocation's definition or host.`);
    }
    if (!previous) invocations.set(invocation, { definition, host });

    if (outcome === 'resolve' || outcome === 'reject') {
      if (kind !== 'await' || !asyncId) throw new Error(`${label} needs an await operation and a promise ID for a settlement.`);
      const settlement = settlements.get(asyncId);
      if (settlement && settlement !== outcome) throw new Error(`${label} conflicts with a previous settlement of the same promise.`);
      settlements.set(asyncId, outcome);
    } else if (outcome && kind !== outcome) {
      throw new Error(`${label} outcome does not match its operation.`);
    }
  }
  return { recording, probes };
}

export function parseRecording(input: unknown, program: Program): Recording {
  return indexRecording(input, program).recording;
}
