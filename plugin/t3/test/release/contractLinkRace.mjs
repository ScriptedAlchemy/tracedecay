import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [script, link, host] = process.argv.slice(2);
const manifest = join(link, 'package.json');

const entry = pathToFileURL(script);
if (host) process.argv = [process.execPath, script, host, '--prepare'];
const refresh = async attempt => {
  const module = await import(`${entry}?attempt=${attempt}`);
  if (!host) await module.prepareContracts();
};

if (process.platform === 'win32') {
  await checkJunctionRetry();
} else {
  await checkAtomicSwap();
}

async function checkJunctionRetry() {
  const create = fs.symlink;
  const creating = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let paused = false;
  let raced;
  fs.symlink = async (target, path, ...args) => {
    if (path !== link || paused) return create(target, path, ...args);
    paused = true;
    creating.resolve();
    await resume.promise;
    try {
      return await create(target, path, ...args);
    } catch (error) {
      raced = error.code;
      throw error;
    }
  };
  syncBuiltinESMExports();

  const pending = refresh('paused');
  try {
    await Promise.race([creating.promise, pending.then(() => assert.fail('The junction was never refreshed'))]);
    await refresh('first');
    await fs.access(manifest);
  } finally {
    resume.resolve();
    await pending;
  }
  assert.equal(raced, 'EEXIST', 'The second refresh created the junction before the first');
}

async function checkAtomicSwap() {
  const inspect = host ? 'realpath' : 'readlink';
  const readTarget = fs[inspect];
  const remove = fs.rm;
  const inspected = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let paused = false;
  let firstRefreshFinished = false;
  let unavailable = false;

  fs[inspect] = async (path, ...args) => {
    const result = await readTarget(path, ...args);
    if (path === link && !paused) {
      paused = true;
      inspected.resolve();
      await resume.promise;
    }
    return result;
  };
  fs.rm = async (path, ...args) => {
    await remove(path, ...args);
    if (path === link && firstRefreshFinished) {
      await fs.access(manifest).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        unavailable = true;
      });
    }
  };
  syncBuiltinESMExports();

  // Pause one refresh with a stale read until the other has returned to its caller.
  const pending = refresh('paused');
  try {
    await Promise.race([inspected.promise, pending.then(() => assert.fail('The stale target was never read'))]);
    await refresh('first');
    await fs.access(manifest);
    firstRefreshFinished = true;
  } finally {
    resume.resolve();
    await pending;
  }
  assert.equal(unavailable, false, 'A second refresh removed the link after the first returned');
}
