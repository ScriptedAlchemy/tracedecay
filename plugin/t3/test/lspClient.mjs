import assert from 'node:assert/strict';

// A minimal LSP client over Content-Length framing for tests. It records every
// frame the server writes so a test can prove notifications got no reply.
export function frame(message) {
  const body = Buffer.from(typeof message === 'string' ? message : JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

export function lspClient(input, output) {
  const frames = [];
  const waiters = new Set();
  let buffer = Buffer.alloc(0);
  let closed = false;
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  output.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) break;
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString('ascii'))?.[1]);
      assert.ok(Number.isSafeInteger(length), 'every frame names its length');
      if (buffer.length < end + 4 + length) break;
      frames.push(JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8')));
      buffer = buffer.subarray(end + 4 + length);
    }
    wake();
  });
  output.on('close', () => { closed = true; wake(); });
  output.on('end', () => { closed = true; wake(); });
  let next = 1000;
  const write = (...messages) => input.write(Buffer.concat(messages.map(frame)));
  // A frame that never arrives fails the test by name instead of hanging it.
  const until = async (predicate, label, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = frames.find(predicate);
      if (found) return found;
      if (closed) assert.fail(`the server closed before ${label}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) assert.fail(`no frame within ${timeoutMs}ms for ${label}`);
      await new Promise(resolve => {
        const waiter = () => { clearTimeout(timer); waiters.delete(waiter); resolve(); };
        const timer = setTimeout(waiter, remaining);
        waiters.add(waiter);
      });
    }
  };
  const reply = id => until(entry => entry.id === id, `answering ${id}`);
  const request = async (method, params, id = next++) => {
    write({ jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) });
    return reply(id);
  };
  const notify = (method, params) => write({ jsonrpc: '2.0', method, ...(params !== undefined && { params }) });
  return { frames, write, reply, request, notify, until };
}
