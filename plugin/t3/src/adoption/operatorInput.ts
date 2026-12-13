import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';

const maxArtifactBytes = 65_536;

export function readAdoptionArtifact(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('The adoption input must be a regular file.');
    const bytes = Buffer.alloc(maxArtifactBytes + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > maxArtifactBytes) throw new Error('The adoption input exceeds the byte limit.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}
