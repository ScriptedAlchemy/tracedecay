// Tell the parent when the real addon has accepted the job. A wall-clock
// delay can send SIGINT while Node is still loading the CLI's modules.
import { createRequire } from 'node:module';
import { checkoutAddon } from './engineResources.mjs';

const { CodeEngine } = createRequire(import.meta.url)(checkoutAddon());
// Large checkouts discover declarations in batches before building a graph.
let signalled = false;
for (const method of ['index', 'declarationNames']) {
  const start = CodeEngine.prototype[method];
  CodeEngine.prototype[method] = function (...args) {
    const job = start.apply(this, args);
    if (!signalled) {
      signalled = true;
      process.send('indexing');
    }
    return job;
  };
}
