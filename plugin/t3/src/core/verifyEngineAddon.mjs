export function verifyEngineAddon({ CodeEngine, CHECKOUT_SOURCE_INPUTS }, { hosted = false } = {}) {
  if (typeof CodeEngine?.prototype.selectProjectCodeV1 !== 'function' ||
      typeof CodeEngine.prototype.declarationNames !== 'function' ||
      typeof CodeEngine.prototype.indexRetained !== 'function') {
    throw new Error('The code engine addon does not implement the worker indexing and selector contract');
  }
  if (hosted && CHECKOUT_SOURCE_INPUTS !== true) {
    throw new Error('The code engine addon does not accept host-supplied checkout sources');
  }
}
