import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { test } from '@rstest/core';
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Stream from 'effect/Stream';
import {
  readFrames, replyFor, writeFrames, type Frame, type InvalidReason, type JsonRpcId, type Outcome,
} from '../../src/core/stdioFrames.ts';

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);

async function* chunks(...parts: (string | Uint8Array)[]) {
  for (const part of parts) yield typeof part === 'string' ? bytes(part) : part;
}

const frames = (input: AsyncIterable<Uint8Array>, options?: { maxFrameBytes?: number }) => Effect.runPromise(Stream.runCollect(readFrames(input, options)));
const line = (message: unknown) => `${JSON.stringify(message)}\n`;
const request = (id: JsonRpcId, method = 'tools/list', params?: object) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
// What identifies a frame here: the reason of an invalid one, otherwise its id.
const detail = (frame: Frame) => 'reason' in frame ? frame.reason : 'id' in frame ? frame.id : undefined;
function failureOf<E>(exit: Exit.Exit<unknown, E>): E {
  assert.ok(Exit.isFailure(exit));
  const [reason] = exit.cause.reasons;
  assert.ok(reason && Cause.isFailReason(reason));
  return reason.error;
}

test('classifies requests, notifications and responses', async () => {
  const result = await frames(chunks(
    line(request(1, 'tools/call', { name: 'search' })),
    line(request('a')),
    line({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    line({ jsonrpc: '2.0', id: 7, result: {} }),
    line({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
  ));
  assert.deepEqual(result, [
    { kind: 'request', id: 1, method: 'tools/call', params: { name: 'search' } },
    { kind: 'request', id: 'a', method: 'tools/list', params: undefined },
    { kind: 'notification', method: 'notifications/initialized', params: undefined },
    { kind: 'response', id: 7 },
    { kind: 'response', id: null },
  ]);
});

test('classifies every invalid message with the id it can trust', async () => {
  const result = await frames(chunks(
    '{"jsonrpc":"2.0","id":1,\n',
    line([request(1)]),
    '42\n',
    'null\n',
    line({ jsonrpc: '1.0', id: 3, method: 'ping' }),
    line({ id: 4, method: 'ping' }),
    line({ jsonrpc: '2.0', id: null, method: 'ping' }),
    line({ jsonrpc: '2.0', id: 1.5, method: 'ping' }),
    line({ jsonrpc: '2.0', id: 2 ** 53, method: 'ping' }),
    line({ jsonrpc: '2.0', id: { nested: true }, method: 'ping' }),
    line({ jsonrpc: '2.0', id: 5, method: 12 }),
    line({ jsonrpc: '2.0', id: 6 }),
    line({ jsonrpc: '2.0', id: [], result: 1 }),
  ));
  assert.deepEqual(result, [
    { kind: 'invalid', reason: 'parse', id: null },
    { kind: 'invalid', reason: 'batch', id: null },
    { kind: 'invalid', reason: 'not-object', id: null },
    { kind: 'invalid', reason: 'not-object', id: null },
    { kind: 'invalid', reason: 'bad-version', id: 3 },
    { kind: 'invalid', reason: 'bad-version', id: 4 },
    { kind: 'invalid', reason: 'bad-id', id: null },
    { kind: 'invalid', reason: 'bad-id', id: null },
    { kind: 'invalid', reason: 'bad-id', id: null },
    { kind: 'invalid', reason: 'bad-id', id: null },
    { kind: 'invalid', reason: 'not-object', id: 5 },
    { kind: 'invalid', reason: 'not-object', id: 6 },
    { kind: 'invalid', reason: 'bad-id', id: null },
  ]);
});

test('tolerates CRLF, ignores blank lines and splits lines across chunks', async () => {
  const text = `${JSON.stringify(request(1))}\r\n\r\n\n${JSON.stringify(request(2))}\r\n`;
  const pieces = [...text].map(character => character);
  const result = await frames(chunks(...pieces));
  assert.deepEqual(result.map(detail), [1, 2]);
  assert.ok(result.every(frame => frame.kind === 'request'));
});

test('decodes a multi-byte character split across chunks', async () => {
  const encoded = bytes(line(request(1, 'tools/call', { name: 'café ☕ 𝄞' })));
  const split = encoded.indexOf(0xf0) + 2;
  const result = await frames(chunks(encoded.subarray(0, encoded.indexOf(0xc3) + 1), encoded.subarray(encoded.indexOf(0xc3) + 1, split), encoded.subarray(split)));
  assert.deepEqual(result, [{ kind: 'request', id: 1, method: 'tools/call', params: { name: 'café ☕ 𝄞' } }]);
});

test('rejects invalid UTF-8 as a parse error and keeps reading', async () => {
  const prefix = bytes('{"jsonrpc":"2.0","method":"');
  const bad = new Uint8Array([...prefix, 0xc3, 0x28, ...bytes('"}\n')]);
  const result = await frames(chunks(bad, line(request(2))));
  assert.deepEqual(result.map(frame => [frame.kind, detail(frame)]), [['invalid', 'parse'], ['request', 2]]);
});

test('reports an oversized line once and resumes after its newline', async () => {
  const maxFrameBytes = 64;
  async function* input() {
    yield bytes(line(request(1)));
    // Twenty chunks of one oversized line, then the line's newline.
    for (let index = 0; index < 20; index += 1) {
      yield bytes('x'.repeat(50));
    }
    yield bytes(`yyy\n${JSON.stringify(request(2))}\n`);
  }
  const result = await frames(input(), { maxFrameBytes });
  assert.deepEqual(result, [
    { kind: 'request', id: 1, method: 'tools/list', params: undefined },
    { kind: 'invalid', reason: 'too-large', id: null },
    { kind: 'request', id: 2, method: 'tools/list', params: undefined },
  ]);
});

test('applies the frame limit to content, excluding CRLF', async () => {
  const exact = JSON.stringify(request(1));
  const maxFrameBytes = bytes(exact).length;
  const over = JSON.stringify(request(10));
  const result = await frames(chunks(`${exact}\r\n${exact}\n${over}\r\n`), { maxFrameBytes });
  assert.deepEqual(result.map(detail), [1, 1, 'too-large']);
});

test('an unterminated final line at EOF is a parse error, even when it is valid JSON', async () => {
  assert.deepEqual(await frames(chunks(line(request(1)), '{"jsonrpc":"2.0","id":9,"me')).then(result => result.at(-1)), {
    kind: 'invalid', reason: 'parse', id: null,
  });
  assert.deepEqual(await frames(chunks(JSON.stringify(request(2)))), [{ kind: 'invalid', reason: 'parse', id: null }]);
  assert.deepEqual(await frames(chunks(line(request(3)))).then(result => result.length), 1);
  // An oversized tail was already reported and is not reported again.
  assert.deepEqual(await frames(chunks('z'.repeat(100)), { maxFrameBytes: 10 }), [{ kind: 'invalid', reason: 'too-large', id: null }]);
});

test('does not alias producer buffers that are reused', async () => {
  const buffer = new Uint8Array(8);
  async function* input() {
    const text = bytes(line(request(1)));
    for (let offset = 0; offset < text.length; offset += buffer.length) {
      const piece = text.subarray(offset, offset + buffer.length);
      buffer.fill(0);
      buffer.set(piece);
      yield buffer.subarray(0, piece.length);
    }
  }
  assert.deepEqual(await frames(input()), [{ kind: 'request', id: 1, method: 'tools/list', params: undefined }]);
});

test('does not alias a reused Node Buffer', async () => {
  const buffer = Buffer.alloc(8);
  async function* input() {
    const text = Buffer.from(line(request(1)));
    for (let offset = 0; offset < text.length; offset += buffer.length) {
      const length = text.copy(buffer, 0, offset, offset + buffer.length);
      yield buffer.subarray(0, length);
      buffer.fill(0x7a);
    }
  }
  assert.deepEqual(await frames(input()), [{ kind: 'request', id: 1, method: 'tools/list', params: undefined }]);
});

test('a read failure mid-line fails without reporting the partial line', async () => {
  async function* input() {
    yield bytes(`${JSON.stringify(request(1))}\n{"jsonrpc":`);
    throw new Error('stdin broke');
  }
  const seen: Frame[] = [];
  const exit = await Effect.runPromiseExit(Stream.runForEach(readFrames(input()), frame => Effect.sync(() => seen.push(frame))));
  assert.equal(failureOf(exit)._tag, 'FrameReadError');
  assert.deepEqual(seen.map(frame => frame.kind), ['request']);
});

test('a failing input fails the stream with a typed read error', async () => {
  async function* input() {
    yield bytes(line(request(1)));
    throw new Error('stdin broke');
  }
  const exit = await Effect.runPromiseExit(Stream.runCollect(readFrames(input())));
  const error = failureOf(exit);
  assert.equal(error._tag, 'FrameReadError');
  assert.ok(error.cause instanceof Error);
  assert.equal(error.cause.message, 'stdin broke');
});

test('replyFor never answers a notification or a response', () => {
  const outcomes: (Outcome | undefined)[] = [undefined, { result: { ok: true } }, { error: { code: -32601, message: 'Method not found' } }];
  for (const method of ['notifications/initialized', 'notifications/roots/list_changed', 'notifications/cancelled', 'tools/call']) {
    for (const outcome of outcomes) assert.equal(replyFor({ kind: 'notification', method, params: undefined }, outcome), undefined);
  }
  for (const outcome of outcomes) {
    assert.equal(replyFor({ kind: 'response', id: 1 }, outcome), undefined);
    assert.equal(replyFor({ kind: 'response', id: null }, outcome), undefined);
  }
});

test('replyFor answers requests with their outcome and id', () => {
  const frame: Extract<Frame, { kind: 'request' }> = { kind: 'request', id: 'r1', method: 'tools/call', params: {} };
  assert.deepEqual(replyFor(frame, { result: { content: [] } }), { jsonrpc: '2.0', id: 'r1', result: { content: [] } });
  assert.deepEqual(replyFor({ ...frame, id: 0 }, { result: null }), { jsonrpc: '2.0', id: 0, result: null });
  const error = { code: -32602, message: 'Invalid params', data: { field: 'name' } };
  assert.deepEqual(replyFor(frame, { error }), { jsonrpc: '2.0', id: 'r1', error });
  assert.throws(() => replyFor(frame), TypeError);
});

test('replyFor answers invalid frames with the JSON-RPC error and id', () => {
  const cases: [reason: InvalidReason, id: JsonRpcId | null, code: number][] = [
    ['parse', null, -32700],
    ['too-large', null, -32600],
    ['batch', null, -32600],
    ['not-object', null, -32600],
    ['not-object', 5, -32600],
    ['bad-version', 3, -32600],
    ['bad-version', null, -32600],
    ['bad-id', null, -32600],
  ];
  for (const [reason, id, code] of cases) {
    const reply = replyFor({ kind: 'invalid', reason, id });
    assert.ok(reply && 'error' in reply);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id, reason);
    assert.equal(reply.error.code, code, reason);
    assert.deepEqual(reply.error.data, { reason });
    assert.equal(typeof reply.error.message, 'string');
  }
});

class SlowSink extends Writable {
  readonly lines: string[] = [];
  pending = 0;
  maxPending = 0;
  constructor() {
    super({ highWaterMark: 16 });
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) {
    this.pending += 1;
    this.maxPending = Math.max(this.maxPending, this.pending);
    setTimeout(() => {
      this.lines.push(chunk.toString());
      this.pending -= 1;
      callback();
    }, Math.random() * 3);
  }
}

test('concurrent writes produce whole lines in call order and wait for drain', async () => {
  const sink = new SlowSink();
  const write = writeFrames(sink);
  const messages = Array.from({ length: 40 }, (_, index) => ({ jsonrpc: '2.0', id: index, result: 'x'.repeat(index * 7) }));
  let drains = 0;
  sink.on('drain', () => { drains += 1; });
  let resolved = 0;
  await Effect.runPromise(Effect.forEach(messages, message => write(message).pipe(Effect.tap(() => Effect.sync(() => {
    // A write resolves only after its own line reached the sink.
    assert.equal(sink.lines.length, message.id + 1);
    // Nothing else was queued behind it: later writes wait their turn.
    assert.equal(sink.writableLength, 0);
    resolved += 1;
  }))), { concurrency: 'unbounded' }));
  assert.equal(resolved, messages.length);
  assert.deepEqual(sink.lines, messages.map(message => `${JSON.stringify(message)}\n`));
  assert.equal(sink.maxPending, 1);
  assert.ok(drains > 0, 'lines larger than the high-water mark wait for drain');
  assert.equal(sink.writableLength, 0);
});

const epipe = () => Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });

test('a peer that closed the stream fails writes as closed instead of throwing', async () => {
  const sink = new Writable({ write: (_chunk, _encoding, callback) => callback(epipe()) });
  const write = writeFrames(sink);
  const first = await Effect.runPromiseExit(write({ jsonrpc: '2.0', id: 1, result: 1 }));
  assert.equal(failureOf(first)._tag, 'FrameWriteError');
  assert.equal(failureOf(first).reason, 'closed');
  await new Promise(resolve => setImmediate(resolve));
  const second = await Effect.runPromiseExit(write({ jsonrpc: '2.0', id: 2, result: 2 }));
  assert.equal(failureOf(second).reason, 'closed');
});

test('writes queued behind a destroyed stream fail as closed', async () => {
  const sink = new Writable({ highWaterMark: 1, write: () => {} });
  const write = writeFrames(sink);
  const pending = Effect.runPromise(Effect.forEach([1, 2, 3], id => Effect.result(write({ jsonrpc: '2.0', id, result: id })), { concurrency: 'unbounded' }));
  await new Promise(resolve => setImmediate(resolve));
  sink.destroy();
  const results = await pending;
  assert.equal(results.length, 3);
  for (const result of results) {
    assert.ok(result._tag === 'Failure');
    assert.equal(result.failure.reason, 'closed');
  }
});

test('an unencodable message fails as failed and writes nothing', async () => {
  const sink = new SlowSink();
  const write = writeFrames(sink);
  const circular: Record<string, unknown> = { jsonrpc: '2.0', id: 1 };
  circular.result = circular;
  const exit = await Effect.runPromiseExit(write(circular));
  assert.equal(failureOf(exit)._tag, 'FrameWriteError');
  assert.equal(failureOf(exit).reason, 'failed');
  await Effect.runPromise(write({ jsonrpc: '2.0', id: 2, result: 2 }));
  assert.deepEqual(sink.lines, [`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: 2 })}\n`]);
});

test('other write errors fail as failed', async () => {
  const sink = new Writable({ write: (_chunk, _encoding, callback) => callback(Object.assign(new Error('disk'), { code: 'EIO' })) });
  const exit = await Effect.runPromiseExit(writeFrames(sink)({ jsonrpc: '2.0', id: 1, result: 1 }));
  assert.equal(failureOf(exit).reason, 'failed');
});

test('an ended stream fails writes as closed', async () => {
  const sink = new PassThrough();
  sink.resume();
  sink.end();
  const exit = await Effect.runPromiseExit(writeFrames(sink)({ jsonrpc: '2.0', id: 1, result: 1 }));
  assert.equal(failureOf(exit).reason, 'closed');
});
