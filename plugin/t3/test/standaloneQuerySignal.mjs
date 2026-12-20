// Tell the parent when the real addon has accepted the job. A wall-clock
// delay can send SIGINT while Node is still loading the CLI's modules.
import { createRequire } from 'node:module';
import { checkoutAddon } from './engineResources.mjs';

const { CodeEngine } = createRequire(import.meta.url)(checkoutAddon());
const index = CodeEngine.prototype.index;
CodeEngine.prototype.index = function (...args) {
  const job = index.apply(this, args);
  process.send('indexing');
  return job;
};
