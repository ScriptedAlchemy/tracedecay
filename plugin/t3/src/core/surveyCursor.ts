import { jsonDigest } from './digest.ts';

export function surveyCursor(generation: string, offset: number) {
  const continuation = jsonDigest([generation, offset]);
  return { offset, continuation };
}
