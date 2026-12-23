import { addAbortSignal } from 'node:stream';

// Standard input as one frame of at most `limit` bytes. A larger frame throws
// the error `tooLarge` makes.
export async function readStdin(signal, limit, tooLarge) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    bytes += chunk.length;
    if (bytes > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
