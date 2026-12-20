import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Semaphore from 'effect/Semaphore';
import * as Stream from 'effect/Stream';

// JSON-RPC 2.0 messages framed one per line on stdio. A notification never
// receives a reply, whatever its method and whether handling it failed.

export type JsonRpcId = string | number;
export type InvalidReason = 'parse' | 'too-large' | 'not-object' | 'batch' | 'bad-version' | 'bad-id';
export type Frame =
  | { kind: 'request'; id: JsonRpcId; method: string; params: unknown }
  | { kind: 'notification'; method: string; params: unknown }
  | { kind: 'response'; id: JsonRpcId | null }
  | { kind: 'invalid'; reason: InvalidReason; id: JsonRpcId | null };
export type RpcError = { code: number; message: string; data?: unknown };
export type Outcome = { result: unknown } | { error: RpcError };
export type Reply =
  | { jsonrpc: '2.0'; id: JsonRpcId | null; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId | null; error: RpcError };

export class FrameReadError extends Data.TaggedError('FrameReadError')<{ cause: unknown }> {}
export class FrameWriteError extends Data.TaggedError('FrameWriteError')<{
  reason: 'closed' | 'failed';
  cause: unknown;
}> {}

export const defaultMaxFrameBytes = 65536;
const newline = 0x0a;
const carriageReturn = 0x0d;

const isId = (value: unknown): value is JsonRpcId =>
  typeof value === 'string' || Number.isSafeInteger(value);
const has = (object: object, key: string) => Object.hasOwn(object, key);
const invalid = (reason: InvalidReason, id: JsonRpcId | null = null): Extract<Frame, { kind: 'invalid' }> => ({ kind: 'invalid', reason, id });

// An object that is neither a request, a notification nor a response is
// reported as `not-object`: it is not a JSON-RPC message object.
function classify(text: string): Frame {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return invalid('parse');
  }
  if (Array.isArray(message)) return invalid('batch');
  if (typeof message !== 'object' || message === null) return invalid('not-object');
  const record = message as Record<string, unknown>;
  const hasId = has(record, 'id');
  const id = hasId && isId(record.id) ? record.id : null;
  if (record.jsonrpc !== '2.0') return invalid('bad-version', id);
  if (has(record, 'method')) {
    if (typeof record.method !== 'string') return invalid('not-object', id);
    if (!hasId) return { kind: 'notification', method: record.method, params: record.params };
    if (id === null) return invalid('bad-id');
    return { kind: 'request', id, method: record.method, params: record.params };
  }
  if (has(record, 'result') || has(record, 'error')) {
    // An error response to an unreadable request carries a null id.
    if (hasId && record.id !== null && id === null) return invalid('bad-id');
    return { kind: 'response', id };
  }
  return invalid('not-object', id);
}

const endOfInput = Symbol('endOfInput');
type LineState = { parts: Uint8Array[]; size: number; skipping: boolean };

const concat = (parts: Uint8Array[], size: number): Uint8Array => {
  const [only] = parts;
  if (only !== undefined && parts.length === 1) return only;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
};

type Line = string | Extract<Frame, { kind: 'invalid' }>;
const decodeLine = (content: Uint8Array): Line | undefined => {
  if (content.length === 0) return undefined;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return invalid('parse');
  }
  return text;
};

// Lines are kept as bytes until their newline arrives, so a multi-byte
// character split across chunks decodes whole. A line longer than the limit is
// reported once and its remaining bytes are dropped, never buffered. The limit
// excludes the newline and a trailing carriage return.
const splitLines = (maxFrameBytes: number) => (state: LineState, chunk: Uint8Array | typeof endOfInput) => {
  // Bytes after the last newline at the end of input are an incomplete
  // message. A failed read never reaches this point.
  if (chunk === endOfInput) return [state, !state.skipping && state.size > 0 ? [invalid('parse')] : []] as const;
  const frames: Line[] = [];
  let { parts, size, skipping } = state;
  let start = 0;
  while (start <= chunk.length) {
    const end = chunk.indexOf(newline, start);
    const stop = end === -1 ? chunk.length : end;
    if (!skipping) {
      const piece = chunk.subarray(start, stop);
      size += piece.length;
      if (size > maxFrameBytes + 1) {
        frames.push(invalid('too-large'));
        parts = [];
        size = 0;
        skipping = true;
      } else if (piece.length > 0) {
        // Copy, since the producer may reuse its buffer. Buffer#slice would
        // alias it.
        parts.push(new Uint8Array(piece));
      }
    }
    if (end === -1) break;
    if (!skipping) {
      const line = concat(parts, size);
      const content = line.length > 0 && line[line.length - 1] === carriageReturn ? line.subarray(0, -1) : line;
      const frame = content.length > maxFrameBytes ? invalid('too-large') : decodeLine(content);
      if (frame !== undefined) frames.push(frame);
    }
    parts = [];
    size = 0;
    skipping = false;
    start = end + 1;
  }
  return [{ parts, size, skipping }, frames] as const;
};

export const readFrameLines = (
  input: AsyncIterable<Uint8Array>, maxFrameBytes: number,
): Stream.Stream<Line, FrameReadError> =>
  Stream.fromAsyncIterable<Uint8Array | typeof endOfInput, FrameReadError>(input, cause => new FrameReadError({ cause })).pipe(
    Stream.concat(Stream.succeed(endOfInput)),
    Stream.mapAccum((): LineState => ({ parts: [], size: 0, skipping: false }), splitLines(maxFrameBytes)),
  );

export const readFrames = (
  input: AsyncIterable<Uint8Array>,
  { maxFrameBytes = defaultMaxFrameBytes }: { maxFrameBytes?: number } = {},
): Stream.Stream<Frame, FrameReadError> =>
  Stream.map(readFrameLines(input, maxFrameBytes), line => typeof line === 'string' ? classify(line) : line);

const invalidRequest = { code: -32600, message: 'Invalid Request' };
const parseError = { code: -32700, message: 'Parse error' };

export function replyFor(frame: Frame, outcome?: Outcome): Reply | undefined {
  switch (frame.kind) {
    case 'notification':
    case 'response':
      return undefined;
    case 'invalid': {
      const base = frame.reason === 'parse' ? parseError : invalidRequest;
      return { jsonrpc: '2.0', id: frame.id, error: { ...base, data: { reason: frame.reason } } };
    }
    case 'request':
      if (outcome === undefined) throw new TypeError(`request ${String(frame.id)} needs an outcome`);
      return 'error' in outcome
        ? { jsonrpc: '2.0', id: frame.id, error: outcome.error }
        : { jsonrpc: '2.0', id: frame.id, result: outcome.result };
  }
}

const closedCodes = new Set(['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END']);
const writeError = (cause: unknown) => {
  const code = (cause as { code?: unknown } | null)?.code;
  return new FrameWriteError({ reason: typeof code === 'string' && closedCodes.has(code) ? 'closed' : 'failed', cause });
};

type Output = NodeJS.WritableStream & {
  destroyed?: boolean;
  writableEnded?: boolean;
};

// One writer per output. Calls run one at a time in call order; each resolves
// once its frame is flushed and the stream has drained.
export function writeFrames(
  output: Output,
  frame: (json: string) => string = json => json + '\n',
): (message: unknown) => Effect.Effect<void, FrameWriteError> {
  let failure: FrameWriteError | undefined;
  // Without a listener an EPIPE from a closed peer would crash the process.
  output.on('error', error => {
    failure ??= writeError(error);
  });
  output.on('close', () => {
    failure ??= new FrameWriteError({ reason: 'closed', cause: undefined });
  });
  const lock = Semaphore.makeUnsafe(1);
  const unavailable = () =>
    failure ??
    (output.destroyed || output.writableEnded ? new FrameWriteError({ reason: 'closed', cause: undefined }) : undefined);

  const writeLine = (line: string) =>
    Effect.callback<void, FrameWriteError>(resume => {
      const blocked = unavailable();
      if (blocked) return resume(Effect.fail(blocked));
      let written = false;
      let drained = true;
      let done = false;
      const finish = (error?: FrameWriteError) => {
        if (done) return;
        if (!error && !(written && drained)) return;
        done = true;
        output.off('drain', onDrain);
        output.off('close', onClose);
        output.off('error', onError);
        resume(error ? Effect.fail(error) : Effect.void);
      };
      const onDrain = () => {
        drained = true;
        finish();
      };
      const onClose = () => finish(unavailable() ?? new FrameWriteError({ reason: 'closed', cause: undefined }));
      const onError = (error: unknown) => finish(writeError(error));
      output.on('drain', onDrain);
      output.on('close', onClose);
      output.on('error', onError);
      drained = output.write(line, error => {
        if (error) return finish(writeError(error));
        written = true;
        finish();
      });
      return Effect.sync(() => {
        output.off('drain', onDrain);
        output.off('close', onClose);
        output.off('error', onError);
      });
    });

  // A message that cannot be encoded is refused before anything is written.
  return message =>
    Effect.try({
      try: () => frame(JSON.stringify(message)),
      catch: cause => new FrameWriteError({ reason: 'failed', cause }),
    }).pipe(Effect.flatMap(writeLine), lock.withPermits(1));
}
