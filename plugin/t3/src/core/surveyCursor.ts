import { createHash } from 'node:crypto';

export function surveyCursor(generation: string, offset: number) {
  const continuation = createHash('sha256').update(JSON.stringify([generation, offset])).digest('hex');
  return { offset, continuation };
}
