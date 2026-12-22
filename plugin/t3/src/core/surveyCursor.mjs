import { createHash } from 'node:crypto';

export function surveyCursor(generation, offset) {
  const continuation = createHash('sha256').update(JSON.stringify([generation, offset])).digest('hex');
  return { offset, continuation };
}
