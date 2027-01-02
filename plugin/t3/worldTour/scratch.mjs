import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function scratch(use) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'td-tour-')));
  try { return await use(directory); } finally { await rm(directory, { recursive: true, force: true, maxRetries: 5 }); }
}
