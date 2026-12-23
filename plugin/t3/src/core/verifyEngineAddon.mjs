export function verifyEngineAddon({ CodeEngine }) {
  if (typeof CodeEngine?.prototype.selectProjectCodeV1 !== 'function' ||
      typeof CodeEngine.prototype.declarationNames !== 'function' ||
      typeof CodeEngine.prototype.indexRetained !== 'function') {
    throw new Error('The code engine addon does not implement the worker indexing and selector contract');
  }
}
