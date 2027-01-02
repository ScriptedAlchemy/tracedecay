// Tell the parent when the real addon has accepted the job, and withhold its
// result until the reader cancels it. The query then cannot finish on its own,
// however small the checkout or fast the machine.
import { createRequire } from 'node:module';
import { checkoutAddon } from './engineResources.mjs';

const { CodeEngine } = createRequire(import.meta.url)(checkoutAddon());
const cancelled = Promise.withResolvers();
const { cancel } = CodeEngine.prototype;
CodeEngine.prototype.cancel = function () {
  cancelled.resolve();
  return cancel.call(this);
};
// A pending promise does not keep the process alive.
const alive = setInterval(() => {}, 1_000);
// Large checkouts discover declarations in batches before building a graph.
let signalled = false;
for (const method of ['index', 'declarationNames']) {
  const start = CodeEngine.prototype[method];
  CodeEngine.prototype[method] = function (...args) {
    const job = start.apply(this, args);
    if (signalled) return job;
    signalled = true;
    process.send('indexing');
    return cancelled.promise.then(() => {
      clearInterval(alive);
      return job;
    });
  };
}
