import { createHash, randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { isPromise } from 'node:util/types';
import { programSchema } from '../../src/workspaces/agents/squad/village/program.ts';
import { indexRecording, parseRecording, recordingSources, type Recording } from '../../src/workspaces/agents/squad/village/recording.ts';

type Event = Recording['events'][number];
type Invocation = object;
type Observation = { state?: object; async?: Promise<unknown>; outcome?: Event['outcome'] };

function objectIds(prefix: string) {
  const ids = new WeakMap<object, string>();
  let count = 0;
  return (value: object) => {
    const existing = ids.get(value);
    if (existing) return existing;
    const id = `${prefix}-${++count}`;
    ids.set(value, id);
    return id;
  };
}

async function save(output: string, recording: Recording) {
  const file = await open(output, 'wx', 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(recording)}\n`);
    } finally {
      await file.close();
    }
  } catch (error) {
    try {
      await unlink(output);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Recording write and cleanup failed.');
    }
    throw error;
  }
}

type ProbePlan = {
  probes: Recording['probes'];
  readSource: (path: string) => Uint8Array;
};

export function createRecorder(input: unknown, plan: ProbePlan) {
  const program = programSchema.parse(input);
  const { revision, analyzer, configuration } = program;
  if (!revision) throw new Error('A program with a known revision is required to record.');
  const sources = recordingSources(program).map(file => {
    const bytes = plan.readSource(file.path);
    if (!(bytes instanceof Uint8Array)) throw new Error(`Expected source bytes for ${file.path}.`);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== file.digest) throw new Error(`Tested source digest differs from the index for ${file.path}.`);
    return { path: file.path, digest };
  });
  const { recording: header, probes } = indexRecording({
    format: 'bramblewick.recording/1', id: randomUUID(), revision, analyzer, configuration,
    sources, probes: plan.probes, events: [],
  }, program);
  const start = performance.now();
  const hostId = objectIds('host');
  const stateId = objectIds('state');
  const promiseId = objectIds('async');
  const invocations = new WeakMap<Invocation, Pick<Event, 'definition' | 'host' | 'invocation'>>();
  const events: Event[] = [];
  let invocationCount = 0;
  let sealed = false;

  return {
    begin(host: object, definition: string): Invocation {
      if (sealed) throw new Error('Recording is sealed for export.');
      if (!probes.has(definition)) throw new Error('No probes declared for this definition.');
      const invocation = {};
      invocations.set(invocation, { definition, host: hostId(host), invocation: `invocation-${++invocationCount}` });
      return invocation;
    },
    observe(invocation: Invocation, operation: string, observation: Observation = {}): void {
      if (sealed) throw new Error('Recording is sealed for export.');
      const scope = invocations.get(invocation);
      if (!scope) throw new Error('Invocation token was not issued by this recorder.');
      if (!probes.get(scope.definition)?.has(operation)) throw new Error('Operation has no declared probe in this invocation.');
      const { state, async, outcome } = observation;
      if (async !== undefined && !isPromise(async)) throw new Error('A promise ID requires a native Promise.');
      events.push({
        ...scope,
        operation,
        at: performance.now() - start,
        ...(state === undefined ? {} : { state: stateId(state) }),
        ...(async === undefined ? {} : { asyncId: promiseId(async) }),
        ...(outcome === undefined ? {} : { outcome }),
      });
    },
    async write(output: string): Promise<void> {
      if (sealed) throw new Error('Recording is sealed for export.');
      const recording = parseRecording({ ...header, events }, program);
      sealed = true;
      try {
        await save(output, recording);
      } catch (error) {
        sealed = false;
        throw error;
      }
      events.length = 0;
    },
  };
}
