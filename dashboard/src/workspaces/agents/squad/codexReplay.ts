import { commandKind } from './commandKind.ts';
import type { FileObservation, Squad, ToolObservation } from './model.ts';

export async function readCodexReplay(file: Blob, signal: AbortSignal): Promise<Squad> {
  const pairs = new Map<string, Pair>();
  const runningResults: { session: string; pair: Pair; at: string | null; order: number }[] = [];
  let project: string | null = null;
  let cwd: string | null = null;
  let startedAt: string | null = null;
  let sessionId: string | null = null;
  let skipped = false;
  let unsafePaths = false;
  let patchFiles = 0;
  let patchLimit = false;

  const limited = await readLines(file, signal, (line, order) => {
    const record = parseObject(line);
    const payload = object(record?.payload);
    if (!payload) {
      skipped = true;
      return;
    }
    const at = stamp(record?.timestamp);
    if (record?.type === 'session_meta') {
      const id = key(payload.id);
      if (sessionId && id && sessionId !== id) throw new Error('Select a single Codex session recording.');
      sessionId ??= id;
      startedAt ??= at;
      project ??= absolutePath(payload.cwd);
      cwd = project;
      return;
    }
    if (record?.type === 'turn_context') {
      if (payload.cwd !== undefined) {
        cwd = absolutePath(payload.cwd);
        project ??= cwd;
      }
      return;
    }
    if (record?.type !== 'response_item') return;

    const type = payload.type;
    const calling = type === 'function_call' || type === 'custom_tool_call';
    const output = type === 'function_call_output' || type === 'custom_tool_call_output';
    if (!calling && !output) return;
    const id = key(payload.call_id);
    if (!id) {
      skipped = true;
      return;
    }
    const family = type === 'function_call' || type === 'function_call_output' ? 'function' : 'custom';
    const pair = pairs.get(id) ?? { call: null, result: null, ambiguous: false };
    pairs.set(id, pair);
    if (calling) {
      const name = key(payload.name);
      const args = type === 'custom_tool_call' ? payload.input : payload.arguments;
      const input = typeof args === 'string' && (name === 'exec_command' || name === 'write_stdin' || name === 'apply_patch')
        ? args : null;
      if (!at) {
        pair.ambiguous = true;
        return;
      }
      if (pair.call) {
        pair.ambiguous ||= pair.call.at !== at || pair.call.family !== family
          || pair.call.name !== name || pair.call.input !== input;
        return;
      }
      let call = input === null ? null : readCall(name, input, family, project, cwd);
      if (call?.kind === 'patch') {
        unsafePaths ||= call.omitted === 'unsafe';
        patchLimit ||= call.omitted === 'limit';
        skipped ||= call.omitted === 'invalid';
        if (patchFiles + call.changes.length > MAX_PATCH_OBSERVATIONS) {
          patchLimit = true;
          call = null;
        } else {
          patchFiles += call.changes.length;
        }
      }
      pair.call = { value: call, family, at, order, name, input };
      return;
    }

    const call = pair.call?.value;
    const result = readResult(payload.output, call);
    const duplicate = at && pair.result && sameResult(pair.result, { value: result, family, at });
    if (duplicate) return;
    if (result?.kind === 'running') runningResults.push({ session: result.session, pair, at, order });
    if (!at || !pair.call || pair.call.family !== family || Date.parse(at) < Date.parse(pair.call.at)
      || pair.result) {
      pair.ambiguous = true;
    } else {
      pair.result = { value: result, family, at, order };
    }
  });
  signal.throwIfAborted();

  const completed: Completed[] = [];
  const processEvents: ProcessEvent[] = [];
  for (const { session, pair, at, order } of runningResults) {
    const invocation = !pair.ambiguous && pair.result?.order === order ? pair.call?.value : null;
    if (invocation?.kind === 'poll') continue;
    processEvents.push({ kind: 'open', session, at, order, tool: invocation?.kind === 'exec' ? invocation.tool : null });
  }
  for (const { call, result, ambiguous } of pairs.values()) {
    if (!call?.value || !result?.value || ambiguous) {
      skipped ||= ambiguous || !!call?.value;
      continue;
    }
    const invocation = call.value;
    const outcome = result.value;
    if (invocation.kind === 'patch' && (outcome.kind === 'applied' || outcome.kind === 'rejected')) {
      const status = outcome.kind === 'applied' ? 'completed' : 'failed';
      const confirmed = outcome.kind === 'applied' ? new Set(outcome.paths) : null;
      for (const { path, action, previousPath, additions, deletions } of invocation.changes) {
        if (confirmed && !confirmed.has(patchResultKey(action, path))) {
          skipped = true;
          continue;
        }
        completed.push({
          order: result.order,
          file: {
            id: eventId(result.order), kind: 'file_change', checkoutId: null, at: result.at, status, path, action,
            ...(previousPath && { previousPath }),
            ...(status === 'completed' && additions !== undefined && { additions, deletions }),
          },
        });
      }
    } else if (invocation.kind === 'exec' && outcome.kind === 'exit') {
      completed.push(command(result.order, result.at, invocation.tool, outcome.code));
    } else if (invocation.kind === 'poll' && outcome.kind === 'exit') {
      const finish = { at: result.at, code: outcome.code, session: invocation.session, order: result.order };
      processEvents.push({ kind: 'poll', finish, at: call.at, order: call.order }, { kind: 'exit', finish, order: result.order });
    } else if (outcome.kind !== 'running' || (invocation.kind === 'poll' && outcome.session !== invocation.session)) {
      skipped = true;
    }
  }

  skipped = finishProcesses(processEvents, completed) || skipped;

  if (!completed.length) throw new Error('No supported Codex replay observations were found.');
  completed.sort((a, b) => a.order - b.order);
  const files: FileObservation[] = [];
  const tools: ToolObservation[] = [];
  let lastObserved: string | null = null;
  for (const item of completed.slice(0, MAX_OBSERVATIONS)) {
    const observation = 'file' in item ? item.file : item.tool;
    if (!lastObserved || Date.parse(observation.at) > Date.parse(lastObserved)) lastObserved = observation.at;
    if ('file' in item) files.push(item.file);
    else tools.push(item.tool);
  }
  const scope = 'codex-replay';
  return {
    scope,
    actors: [{
      id: scope, name: 'Codex recording', provider: 'codex', parentId: null, link: 'root',
      retained: true, status: null, startedAt, endedAt: lastObserved, files, tools,
    }],
    operations: [],
    requests: [],
    coverage: {
      actors: 'partial',
      operations: 'unavailable',
      requests: 'unavailable',
      stale: false,
      reasons: [
        'Replay shows recorded file changes and command results from one local session.',
        ...(skipped ? ['Malformed, unsupported, unfinished, or ambiguous tool records were omitted.'] : []),
        ...(unsafePaths ? ['Patch paths that could not be safely mapped to the recorded project were omitted.'] : []),
        ...(limited || patchLimit || completed.length > MAX_OBSERVATIONS
          ? ['Replay reached a size or record limit. Some observations were omitted.'] : []),
      ],
    },
  };
}

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_LINE_BYTES = 512 * 1024;
const MAX_LINES = 50_000;
const MAX_OBSERVATIONS = 4_000;
const MAX_PATCH_FILES = 64;
const MAX_PATCH_OBSERVATIONS = 8_000;

const chunkHeader = String.raw`(?:Chunk ID: [\w-]+\r?\n)?`;
const wallTime = String.raw`(?:Wall time: \d+(?:\.\d+)? seconds\r?\n)?`;
const patchEnvelope = new RegExp(
  String.raw`^${chunkHeader}${wallTime}(?:Exit code: (-?\d+)\r?\n${wallTime}(?:Original token count: \d+\r?\n)?(?:Final output|Output):\r?\n)?`,
);
const processEnvelope = new RegExp(
  String.raw`^${chunkHeader}${wallTime}(?:Process exited with code (-?\d+)|Process running with session ID (\d{1,20}))(?=\r?\n|$)`,
);

type RecordValue = Record<string, unknown>;
type Stamp<T> = { value: T; at: string; family: 'function' | 'custom' };
type Recorded<T> = Stamp<T> & { order: number };
type Pair = {
  call: (Recorded<Call | null> & { name: string | null; input: string | null }) | null;
  result: Recorded<Result | null> | null;
  ambiguous: boolean;
};
type Change = {
  path: string;
  action: 'add' | 'update' | 'delete' | 'rename';
  previousPath?: string;
  additions?: number;
  deletions?: number;
};
type PatchChanges = { changes: readonly Change[]; omitted: 'unsafe' | 'invalid' | 'limit' | null };
type Call =
  | { kind: 'exec'; tool: ToolObservation['kind'] }
  | { kind: 'poll'; session: string }
  | (PatchChanges & { kind: 'patch'; project: string | null; cwd: string | null });
type Result =
  | { kind: 'exit'; code: number }
  | { kind: 'running'; session: string }
  | { kind: 'applied'; paths: readonly string[] }
  | { kind: 'rejected' };
type Completed = { order: number } & ({ file: FileObservation } | { tool: ToolObservation });
type Finish = { session: string; at: string; order: number; code: number };
type ProcessEvent =
  | { kind: 'open'; session: string; at: string | null; order: number; tool: ToolObservation['kind'] | null }
  | { kind: 'poll'; at: string; order: number; finish: Finish }
  | { kind: 'exit'; order: number; finish: Finish };
type Process = { at: string; tool: ToolObservation['kind']; finish: Finish | null; ambiguous: boolean };

function sameResult(first: Stamp<Result | null>, next: Stamp<Result | null>) {
  return first.family === next.family && first.at === next.at && JSON.stringify(first.value) === JSON.stringify(next.value);
}

function key(value: unknown) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 ? value : null;
}

function stamp(value: unknown) {
  if (typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))) return null;
  const day = value.slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? value : null;
}

function object(value: unknown): RecordValue | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null;
}

function parseObject(value: string) {
  try {
    return object(JSON.parse(value));
  } catch {
    return null;
  }
}

function readCall(name: string | null, input: string, family: 'function' | 'custom', project: string | null, cwd: string | null): Call | null {
  if (name === 'apply_patch') {
    const patch = family === 'custom' ? input : parseObject(input)?.patch;
    return typeof patch === 'string' ? { kind: 'patch', ...readPatch(patch, project, cwd), project, cwd } : null;
  }
  if (name === 'exec_command' || name === 'write_stdin') {
    const args = parseObject(input);
    if (name === 'exec_command' && typeof args?.cmd === 'string' && args.cmd.trim()) {
      return { kind: 'exec', tool: commandKind(args.cmd) };
    }
    const id = args?.session_id;
    const session = typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : id;
    if (name === 'write_stdin' && typeof session === 'string' && /^\d{1,20}$/.test(session)) {
      return { kind: 'poll', session };
    }
  }
  return null;
}

function readResult(value: unknown, call: Call | null | undefined): Result | null {
  if (typeof value !== 'string') return null;
  if (call?.kind === 'patch') {
    const wrapper = patchEnvelope.exec(value);
    const body = value.slice(wrapper?.[0].length ?? 0);
    const code = wrapper?.[1];
    if (/^apply_patch verification failed(?::|\r?\n|$)/.test(body)) {
      return code === undefined || Number(code) !== 0 ? { kind: 'rejected' } : null;
    }
    if (code !== undefined && Number(code) !== 0) return null;
    if (!body.startsWith('Success. Updated the following files:')) return null;
    const lines = body.split(/\r?\n/);
    while (lines.at(-1) === '') lines.pop();
    if (lines[0] !== 'Success. Updated the following files:') return null;
    const paths = new Map<string, string>();
    for (const line of lines.slice(1)) {
      const row = /^([AMD]) (.+)$/.exec(line);
      if (!row) return null;
      const path = projectPath(row[2]!, call.project, call.cwd);
      if (!path) continue;
      const action = row[1]!;
      const previous = paths.get(path);
      if (previous && previous !== action) return null;
      paths.set(path, action);
      if (paths.size > MAX_PATCH_FILES) return null;
    }
    return { kind: 'applied', paths: [...paths].map(([path, action]) => `${action} ${path}`).sort() };
  }

  const header = processEnvelope.exec(value);
  if (header?.[2]) return { kind: 'running', session: header[2] };
  const code = Number(header?.[1]);
  return Number.isSafeInteger(code) ? { kind: 'exit', code } : null;
}

function absolutePath(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('/') || value.startsWith('//')
    || /[\\\x00-\x1f\x7f]/.test(value)) return null;
  const parts = value.split('/').filter((part) => part && part !== '.');
  return parts.length && !parts.includes('..') ? '/' + parts.join('/') : null;
}

function projectPath(value: string, project: string | null, cwd: string | null) {
  if (!project || (!value.startsWith('/') && !cwd) || value.endsWith('/') || value.split('/').at(-1) === '.') return null;
  const absolute = absolutePath(value.startsWith('/') ? value : `${cwd}/${value}`);
  if (!absolute?.startsWith(project + '/')) return null;
  const relative = absolute.slice(project.length + 1);
  return relative.length <= 512 && relative.split('/').every((part) =>
    /^[a-z\d_.-]{1,128}$/i.test(part) && !/^\.(?:git|ssh|aws|codex|env(?:\..*)?)$/i.test(part)
  ) ? relative : null;
}

function readPatch(input: string, project: string | null, cwd: string | null): PatchChanges {
  const lines = input.trimEnd().split(/\r?\n/);
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return { changes: [], omitted: 'invalid' };
  const changes: Change[] = [];
  let omitted: PatchChanges['omitted'] = null;
  let change: Change | null = null;
  let headers = 0;
  for (const line of lines.slice(1, -1)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      if (++headers > MAX_PATCH_FILES) return { changes: [], omitted: 'limit' };
      const path = projectPath(header[2]!, project, cwd);
      const action = header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'update';
      change = path ? { path, action, ...(action !== 'delete' && { additions: 0, deletions: 0 }) } : null;
      if (change) changes.push(change);
      else omitted = 'unsafe';
    } else if (line.startsWith('*** Move to: ') && change) {
      const path = projectPath(line.slice(13), project, cwd);
      if (path && change.action === 'update') {
        change.previousPath = change.path;
        change.path = path;
        change.action = 'rename';
      } else {
        changes.pop();
        change = null;
        omitted = path ? 'invalid' : 'unsafe';
      }
    } else if (change?.additions !== undefined && line.startsWith('+')) {
      change.additions++;
    } else if (change?.deletions !== undefined && line.startsWith('-')) {
      change.deletions++;
    }
  }
  const paths = new Set(changes.map(({ path }) => path));
  if (paths.size !== changes.length || !headers) return { changes: [], omitted: 'invalid' };
  return { changes, omitted };
}

function finishProcesses(events: ProcessEvent[], completed: Completed[]) {
  const active = new Map<string, Process | null>();
  const polling = new Map<Finish, Process>();
  const runs: Process[] = [];
  let skipped = false;
  for (const event of events.sort((a, b) => a.order - b.order)) {
    if (event.kind === 'open') {
      const previous = active.get(event.session);
      if (!event.tool || !event.at || active.has(event.session)) {
        if (previous) previous.ambiguous = true;
        active.set(event.session, null);
        skipped = true;
      } else {
        const run = { at: event.at, tool: event.tool, finish: null, ambiguous: false };
        active.set(event.session, run);
        runs.push(run);
      }
    } else if (event.kind === 'poll') {
      const run = active.get(event.finish.session);
      if (run && Date.parse(event.at) >= Date.parse(run.at)) polling.set(event.finish, run);
      else skipped = true;
    } else {
      const run = polling.get(event.finish);
      if (!run) continue;
      if (run.finish) run.ambiguous = true;
      else run.finish = event.finish;
      if (active.get(event.finish.session) === run) active.delete(event.finish.session);
    }
  }
  for (const { finish, tool, ambiguous } of runs) {
    if (finish && !ambiguous) completed.push(command(finish.order, finish.at, tool, finish.code));
    else skipped = true;
  }
  return skipped;
}

function patchResultKey(action: Change['action'], path: string) {
  return `${action === 'add' ? 'A' : action === 'delete' ? 'D' : 'M'} ${path}`;
}

function eventId(order: number) {
  return `codex-${String(order).padStart(5, '0')}`;
}

function command(order: number, at: string, kind: ToolObservation['kind'], exitCode: number): Completed {
  return { order, tool: { id: eventId(order), at, kind, status: exitCode === 0 ? 'completed' : 'failed', checkoutId: null, exitCode } };
}

async function readLines(file: Blob, signal: AbortSignal, record: (line: string, order: number) => void) {
  signal.throwIfAborted();
  const buffer = new Uint8Array(MAX_LINE_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let order = 0;
  let oversized = false;
  let limited = file.size > MAX_BYTES;
  const end = Math.min(file.size, MAX_BYTES);
  function flush() {
    order++;
    if (oversized) {
      limited = true;
    } else if (length > 0) {
      let line: string;
      try {
        line = decoder.decode(buffer.subarray(0, length));
      } catch {
        line = '\uFFFD';
      }
      if (line.trim()) record(line, order);
    }
    length = 0;
    oversized = false;
  }
  for (let offset = 0; offset < end;) {
    const next = Math.min(offset + 64 * 1024, end);
    let bytes: ArrayBuffer;
    try {
      bytes = await file.slice(offset, next).arrayBuffer();
    } catch {
      signal.throwIfAborted();
      throw new Error('Could not read the selected recording.');
    }
    signal.throwIfAborted();
    const chunk = new Uint8Array(bytes);
    offset = next;
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const stop = newline < 0 ? chunk.length : newline;
      oversized ||= length + stop - start > MAX_LINE_BYTES;
      if (!oversized) {
        buffer.set(chunk.subarray(start, stop), length);
        length += stop - start;
      }
      if (newline < 0) break;
      flush();
      if (order >= MAX_LINES) return limited || stop + 1 < chunk.length || offset < end;
      start = stop + 1;
    }
  }
  if (end === file.size && (length > 0 || oversized)) flush();
  return limited;
}
