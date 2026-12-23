import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

// T3 keeps the maps of a project where only the host can reach them. The host
// and the reader exchange them as files in the worker's cache folder, because
// a map does not fit in a frame. Each of these can be written again.
const fileLimit = 64 * 1024 * 1024;

export const catalogueFile = (revision: number) => `maps-${revision}.json`;
export const mapFile = (stamp: string) => `map-${stamp}.json`;
export const changesFile = (stamp: string) => `map-changes-${stamp}.json`;

/** The value in a file, or nothing if it is missing, incomplete or not a plain file. */
export async function readJson(directory: string, name: string): Promise<unknown> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    return info.isFile() && info.size <= fileLimit ? JSON.parse(await handle.readFile('utf8')) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** A reader sees the whole file or none of it. */
export async function writeJson(directory: string, name: string, value: unknown) {
  const temporary = join(directory, '.' + name + '.' + randomUUID());
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(value)); } finally { await file.close(); }
    await rename(temporary, join(directory, name));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Exchanged files of an earlier process. One that another server still needs is asked for again. */
export async function tidy(directory: string) {
  for (const name of await readdir(directory)) if (/^\.?maps?-/.test(name)) await forget(directory, name);
}
export const forget = (directory: string, name: string) => rm(join(directory, name), { force: true });
