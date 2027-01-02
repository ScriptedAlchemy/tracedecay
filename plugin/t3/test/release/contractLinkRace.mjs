import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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

// Whatever a refresh does to the link, a reader must find a manifest behind it.
// Look after every file operation of both refreshes, so a gap between any two
// of them is seen however short it is.
async function checkAtomicSwap() {
  const inspect = host ? 'realpath' : 'readlink';
  const inspected = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let paused = false;
  const gaps = [];
  assert.ok(existsSync(manifest), 'The link starts without a manifest');
  for (const [name, call] of Object.entries(fs)) {
    if (typeof call !== 'function' || call.constructor.name !== 'AsyncFunction') continue;
    fs[name] = async (...args) => {
      try {
        return await call(...args);
      } finally {
        if (!existsSync(manifest)) gaps.push(name);
        if (name === inspect && args[0] === link && !paused) {
          paused = true;
          inspected.resolve();
          await resume.promise;
        }
      }
    };
  }
  syncBuiltinESMExports();

  // Pause one refresh with a stale read until the other has returned to its caller.
  const pending = refresh('paused');
  try {
    await Promise.race([inspected.promise, pending.then(() => assert.fail('The stale target was never read'))]);
    await refresh('first');
  } finally {
    resume.resolve();
    await pending;
  }
  assert.deepEqual(gaps, [], 'The contracts manifest was unreadable after these file operations');
}
