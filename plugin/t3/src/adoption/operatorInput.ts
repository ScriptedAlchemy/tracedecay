import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { maxAdoptionBytes } from './limits.ts';

export function readAdoptionArtifact(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw new Error('The adoption input must be a regular file.');
    if (file.size > maxAdoptionBytes) throw new Error('The adoption input exceeds the byte limit.');
    const bytes = Buffer.allocUnsafe(file.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== file.size) throw new Error('The adoption input changed while reading.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}
