import { writeSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import * as Effect from 'effect/Effect';
import * as TestClock from 'effect/testing/TestClock';
import { AutomationError } from '../src/automation/contracts.ts';
import { standaloneAutomationProgram } from '../src/standaloneAutomation.ts';

const [store, config, output, pause] = process.argv.slice(2);
const resume = () => new Promise(resolve => {
  process.once('message', resolve);
  writeSync(1, 'paused\n');
});

if (pause === 'close') {
  const open = fs.open;
  fs.open = async (path, ...args) => {
    const handle = await open(path, ...args);
    if (String(path).endsWith('.tmp')) {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); await resume(); };
    }
    return handle;
  };
} else {
  const rename = fs.rename;
  fs.rename = async (...args) => { await resume(); return rename(...args); };
}
syncBuiltinESMExports();

try {
  await Effect.runPromise(TestClock.setTime(10_000).pipe(
    Effect.andThen(standaloneAutomationProgram({
      store, config, output, owner: 'old',
      generators: { codex: { content: async () => ({ text: 'old report', billing: 'charged' }) } },
    }, { operation: 'tick' })),
    Effect.provide(TestClock.layer()),
  ));
  writeSync(1, 'finished\n');
} catch (error) {
  if (!(error instanceof AutomationError) || error.reason !== 'stale') throw error;
  writeSync(1, 'stale\n');
} finally {
  process.disconnect();
}
