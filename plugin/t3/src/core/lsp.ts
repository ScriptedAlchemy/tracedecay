import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Cause from 'effect/Cause';
import * as Data from 'effect/Data';
import * as Deferred from 'effect/Deferred';
import * as Effect from 'effect/Effect';
import * as FiberMap from 'effect/FiberMap';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as Semaphore from 'effect/Semaphore';
import * as Stream from 'effect/Stream';
import { checkoutIdentity } from './standaloneIdentity.ts';
import { capabilities, documentPath, LspErrorCode, lspRecovery, makeLspFeatures, responseError } from './lspFeatures.ts';
import type { CheckoutPaths, DocumentView, OpenDocument, WithQueries } from './lspFeatures.ts';
import { maxReadBytes } from './readPolicy.ts';
import { standaloneServerInfo } from './standaloneServerInfo.ts';
import { readFrames, replyFor, writeFrames } from './stdioFrames.ts';
import type { Frame, JsonRpcId, Outcome, Reply } from './stdioFrames.ts';

// A Language Server Protocol server on standard input and output for one
// checkout. Messages use LSP Content-Length framing; each body is classified by
// the shared JSON-RPC frame reader. Notifications never receive a reply.
// Requests run concurrently up to a fixed bound, each with its own deadline.
// `$/cancelRequest` interrupts one and answers RequestCancelled.

export type { WithQueries } from './lspFeatures.ts';
export type LspServerOptions = { readonly checkoutPath: string; readonly withQueries: WithQueries };

// Room for JSON framing of an open document.
export const maxLspFrameBytes = 2 * maxReadBytes;
const maxHeaderBytes = 4096;
const maxPendingRequests = 32;
const requestConcurrency = 2;
const maxDocuments = 128;
const maxDocumentBytes = 1024 * 1024; // Native engine source limit.
// Leave the native roster's remaining MiB for the bounded disk sample.
const maxDocumentBytesPerConnection = 7 * 1024 * 1024;

export class LspHeaderError extends Data.TaggedError('LspHeaderError')<{ detail: string }> {}

const lf = 0x0a;
const cr = 0x0d;
const space = new Uint8Array([0x20]);
const newline = new Uint8Array([lf]);

// Raw CR and LF bytes can occur in JSON only as whitespace, and never inside a
// multi-byte UTF-8 sequence, so a body with them replaced by spaces is the same
// message on a single line.
function singleLine(bytes: Uint8Array) {
  const copy = new Uint8Array(bytes);
  for (let index = 0; index < copy.length; index += 1) if (copy[index] === lf || copy[index] === cr) copy[index] = 0x20;
  return copy;
}

function contentLength(header: string) {
  let length: number | undefined;
  for (const line of header.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) throw new LspHeaderError({ detail: 'malformed' });
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'content-length') {
      if (length !== undefined || !/^\d{1,10}$/.test(value)) throw new LspHeaderError({ detail: 'content-length' });
      length = Number(value);
    } else if (name === 'content-type') {
      const charset = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(value)?.[1]?.trim().toLowerCase();
      if (charset !== undefined && charset !== 'utf-8' && charset !== 'utf8') throw new LspHeaderError({ detail: 'charset' });
    }
  }
  if (length === undefined) throw new LspHeaderError({ detail: 'content-length' });
  return length;
}

// Converts Content-Length frames to one line per message for readFrames. Bodies
// stream through without buffering, so readFrames applies the size limit. A
// return forwards to the source at once, even while a read is pending.
export function contentLengthLines(input: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      const source = input[Symbol.asyncIterator]();
      const ready: Uint8Array[] = [];
      let header: number[] = [];
      let remaining = -1;
      const accept = (chunk: Uint8Array) => {
        let offset = 0;
        while (offset < chunk.length) {
          if (remaining < 0) {
            header.push(chunk[offset++]!);
            const size = header.length;
            if (size > maxHeaderBytes) throw new LspHeaderError({ detail: 'too-large' });
            if (size < 4 || header[size - 4] !== cr || header[size - 3] !== lf || header[size - 2] !== cr || header[size - 1] !== lf) continue;
            remaining = contentLength(Buffer.from(header.slice(0, -4)).toString('latin1'));
            header = [];
            // An empty body is still a message, and not valid JSON.
            if (remaining === 0) {
              ready.push(space, newline);
              remaining = -1;
            }
            continue;
          }
          const take = Math.min(remaining, chunk.length - offset);
          ready.push(singleLine(chunk.subarray(offset, offset + take)));
          offset += take;
          remaining -= take;
          if (remaining === 0) {
            ready.push(newline);
            remaining = -1;
          }
        }
      };
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          while (ready.length === 0) {
            const step = await source.next();
            if (step.done) return { done: true, value: undefined };
            accept(step.value);
          }
          return { done: false, value: ready.shift()! };
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          await source.return?.();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

type Output = Parameters<typeof writeFrames>[0];

const writeLspFrames = (output: Output) =>
  writeFrames(output, json => `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);

const InitializeParams = Schema.Struct({
  rootUri: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workspaceFolders: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Struct({ uri: Schema.String })))),
});
const decodeInitialize = Schema.decodeUnknownResult(InitializeParams);
const uri = Schema.String.check(Schema.isBetweenLength(1, 8192));
const version = Schema.Int.check(Schema.isBetween({ minimum: -2_147_483_648, maximum: 2_147_483_647 }));
const OpenParams = Schema.Struct({ textDocument: Schema.Struct({ uri, version, text: Schema.String }) });
const ChangeParams = Schema.Struct({
  textDocument: Schema.Struct({ uri, version }),
  contentChanges: Schema.Array(Schema.Struct({
    text: Schema.String, range: Schema.optionalKey(Schema.Unknown), rangeLength: Schema.optionalKey(Schema.Unknown),
  })),
});
const CloseParams = Schema.Struct({ textDocument: Schema.Struct({ uri }) });
const CancelParams = Schema.Struct({ id: Schema.Union([Schema.String, Schema.Int]) });

const idKey = (id: JsonRpcId) => `${typeof id}:${id}`;
const errorOutcome = (code: number, message: string, data?: unknown): Outcome =>
  ({ error: { code, message, ...(data !== undefined && { data }) } });

type Streams = { input: AsyncIterable<Uint8Array>; output: Output };
type Phase = 'uninitialized' | 'running' | 'shutdown';
type Features = ReturnType<typeof makeLspFeatures>;

// Serves until `exit` or the end of input. Returns the process exit code: 0
// after a shutdown request, otherwise 1, as LSP specifies.
export const serveLspStdio = Effect.fn('TraceDecay.serveLspStdio')(function* (
  { checkoutPath, withQueries }: LspServerOptions,
  { input, output }: Streams,
) {
  return yield* Effect.scoped(Effect.gen(function* () {
    const write = writeLspFrames(output);
    const finished = yield* Deferred.make<number>();
    const requests = yield* FiberMap.make<string>();
    const permits = yield* Semaphore.make(requestConcurrency);
    let phase: Phase = 'uninitialized';
    let shutdownRequested = false;
    let closing = false;
    let features: Features | undefined;
    let checkout: (CheckoutPaths & { checkoutId: string }) | undefined;
    let desynchronized = false;
    let retainedBytes = 0;
    const documents = new Map<string, OpenDocument>();
    const pendingChanges = new Set<Set<string>>();

    // A closed output ends the session; the client can no longer hear it.
    const send = (reply: Reply | undefined) => reply === undefined ? Effect.void
      : write(reply).pipe(Effect.catch(() => Deferred.succeed(finished, 1)), Effect.asVoid);

    const changed = (path: string) => {
      for (const paths of pendingChanges) if (paths.size < maxDocuments) paths.add(path);
    };

    const track = (path: string, uri: string, version: number, text: string | undefined) => {
      const previous = documents.get(path);
      if (previous?.state === 'current') retainedBytes -= previous.size;
      const size = text === undefined ? 0 : Buffer.byteLength(text);
      if (text === undefined || size > maxDocumentBytes || retainedBytes + size > maxDocumentBytesPerConnection ||
          /[\0\uD800-\uDFFF]/u.test(text)) {
        documents.set(path, { uri, version, state: 'unsynchronized' });
      } else {
        const digest = createHash('sha256').update(text).digest('hex');
        retainedBytes += size;
        documents.set(path, { uri, version, size, text, digest, state: 'current' });
      }
      changed(path);
    };

    // Document notifications keep the editor's view. One that cannot be read
    // leaves the server unsure of every buffer, so later answers are refused.
    const notify = (method: string, params: unknown) => {
      if (phase !== 'running' || !checkout) return;
      const paths = checkout;
      const decode = <S extends Schema.Decoder<unknown>>(schema: S) => {
        const decoded = Schema.decodeUnknownResult(schema)(params);
        if (Result.isFailure(decoded)) desynchronized = true;
        return Result.isSuccess(decoded) ? decoded.success as S['Type'] : undefined;
      };
      if (method === 'textDocument/didOpen') {
        const value = decode(OpenParams);
        const path = value && documentPath(paths, value.textDocument.uri);
        if (!value || !path || documents.has(path)) return;
        if (documents.size >= maxDocuments) {
          desynchronized = true;
          return;
        }
        const { uri, version, text } = value.textDocument;
        track(path, uri, version, text);
      } else if (method === 'textDocument/didChange') {
        const value = decode(ChangeParams);
        const path = value && documentPath(paths, value.textDocument.uri);
        if (!value || !path) return;
        const previous = documents.get(path);
        if (!previous || value.textDocument.version <= previous.version) return;
        const [change] = value.contentChanges;
        const text = value.contentChanges.length === 1 && change?.range === undefined && change?.rangeLength === undefined
          ? change?.text : undefined;
        track(path, previous.uri, value.textDocument.version, text);
      } else if (method === 'textDocument/didSave' || method === 'textDocument/didClose') {
        const value = decode(CloseParams);
        const path = value && documentPath(paths, value.textDocument.uri);
        if (path && method === 'textDocument/didSave') changed(path);
        else if (path) {
          const previous = documents.get(path);
          if (!previous) return;
          if (previous.state === 'current') retainedBytes -= previous.size;
          documents.delete(path);
          changed(path);
        }
      }
    };

    const initialize = (frame: Extract<Frame, { kind: 'request' }>) => Effect.gen(function* () {
      if (phase !== 'uninitialized') {
        return yield* send(replyFor(frame, errorOutcome(LspErrorCode.InvalidRequest, 'initialize may be sent only once')));
      }
      const params = decodeInitialize(frame.params);
      if (Result.isFailure(params)) {
        return yield* send(replyFor(frame, errorOutcome(LspErrorCode.InvalidParams, 'Invalid params', { detail: params.failure.message })));
      }
      const resolved = yield* Effect.result(checkoutIdentity(checkoutPath));
      if (Result.isFailure(resolved)) {
        const { reason, diagnostic } = resolved.failure;
        return yield* send(replyFor(frame, errorOutcome(LspErrorCode.RequestFailed, `The checkout is unavailable: ${reason}`, {
          retry: false, reason, checkoutPath: resolve(checkoutPath), diagnostic, recovery: lspRecovery,
        })));
      }
      const named = resolve(checkoutPath);
      const bases = [...new Set([resolved.success.root, named])];
      const clientRoots = [params.success.rootUri, ...(params.success.workspaceFolders ?? []).map(folder => folder.uri)];
      const spelled = clientRoots.flatMap(root => {
        try {
          return root ? [fileURLToPath(root)] : [];
        } catch {
          return [];
        }
      }).find(path => bases.includes(path));
      checkout = { root: resolved.success.root, checkoutId: resolved.success.checkoutId, bases, outputBase: spelled ?? named };
      features = makeLspFeatures({ checkout, withQueries });
      phase = 'running';
      yield* send(replyFor(frame, { result: { capabilities, serverInfo: standaloneServerInfo } }));
    });

    const request = (frame: Extract<Frame, { kind: 'request' }>) => Effect.gen(function* () {
      const { id, method, params } = frame;
      if (method === 'initialize') return yield* initialize(frame);
      if (phase === 'uninitialized') {
        return yield* send(replyFor(frame, errorOutcome(LspErrorCode.ServerNotInitialized, 'Server not initialized')));
      }
      if (phase === 'shutdown') return yield* send(replyFor(frame, errorOutcome(LspErrorCode.InvalidRequest, 'Server is shut down')));
      if (method === 'shutdown') {
        phase = 'shutdown';
        shutdownRequested = true;
        return yield* send(replyFor(frame, { result: null }));
      }
      // The reply carries each handler's result as opaque JSON.
      const handler: ((params: unknown, view: DocumentView) => Effect.Effect<unknown, unknown>) | undefined =
        features && Object.hasOwn(features, method) ? features[method as keyof Features] : undefined;
      if (!handler) return yield* send(replyFor(frame, errorOutcome(LspErrorCode.MethodNotFound, `Method not found: ${method}`)));
      const key = idKey(id);
      if (FiberMap.hasUnsafe(requests, key)) {
        return yield* send(replyFor(frame, errorOutcome(LspErrorCode.InvalidRequest, 'A request with this id is still running')));
      }
      if ((yield* FiberMap.size(requests)) >= maxPendingRequests) {
        return yield* send(replyFor(frame, errorOutcome(LspErrorCode.RequestFailed, 'Too many requests in progress', { reason: 'busy' })));
      }
      const changes = new Set<string>();
      pendingChanges.add(changes);
      const stale = () => errorOutcome(LspErrorCode.ContentModified, 'Content modified', { state: 'stale', changed: [...changes] });
      let answered = false;
      const answer = (outcome: Outcome) => Effect.uninterruptible(Effect.suspend(() => {
        if (answered) return Effect.void;
        answered = true;
        if (!('error' in outcome && (outcome.error.code === LspErrorCode.InvalidParams ||
          outcome.error.code === LspErrorCode.RequestCancelled))) {
          if (desynchronized) outcome = errorOutcome(LspErrorCode.ContentModified, 'Content modified', { state: 'unsynchronized' });
          else if (changes.size) outcome = stale();
        }
        return send(replyFor(frame, outcome));
      }));
      const run = Effect.suspend(() => changes.size ? answer(stale()) :
        handler(params, { documents: new Map(documents), desynchronized }).pipe(
          Effect.matchCause({
            onSuccess: (result): Outcome => ({ result }),
            onFailure: (cause): Outcome => ({ error: responseError(Cause.squash(cause), checkout!.root) }),
          }),
          Effect.flatMap(answer),
        ));
      const task = permits.withPermit(run).pipe(
        Effect.onInterrupt(() => closing ? Effect.void : answer(errorOutcome(LspErrorCode.RequestCancelled, 'Request cancelled'))),
        Effect.ensuring(Effect.sync(() => { pendingChanges.delete(changes); })),
      );
      yield* FiberMap.run(requests, key, task);
    });

    const dispatch = (frame: Frame) => {
      switch (frame.kind) {
        case 'response':
          return Effect.void;
        case 'invalid':
          // An oversized message may have been a document change that was lost.
          if (frame.reason === 'too-large') desynchronized = true;
          return send(replyFor(frame));
        case 'notification': {
          if (frame.method === 'exit') return Deferred.succeed(finished, shutdownRequested ? 0 : 1);
          if (frame.method === '$/cancelRequest') {
            const cancel = Schema.decodeUnknownResult(CancelParams)(frame.params);
            // Interruption waits for the request's finalizers; keep reading meanwhile.
            return Result.isSuccess(cancel)
              ? Effect.asVoid(Effect.forkScoped(FiberMap.remove(requests, idKey(cancel.success.id)))) : Effect.void;
          }
          return Effect.sync(() => notify(frame.method, frame.params));
        }
        case 'request':
          return request(frame);
      }
    };

    const reading = readFrames(contentLengthLines(input), { maxFrameBytes: maxLspFrameBytes }).pipe(
      Stream.runForEach(dispatch),
      Effect.matchEffect({
        onSuccess: () => Deferred.succeed(finished, shutdownRequested ? 0 : 1),
        // Framing cannot resume after a malformed header.
        onFailure: error => Effect.andThen(
          error.cause instanceof LspHeaderError
            ? send({ jsonrpc: '2.0', id: null, error: { code: LspErrorCode.ParseError, message: 'Parse error', data: { reason: 'header', detail: error.cause.detail } } })
            : Effect.void,
          Deferred.succeed(finished, 1)),
      }),
    );
    yield* Effect.forkScoped(reading);
    const code = yield* Deferred.await(finished);
    closing = true;
    return code;
  }));
});
