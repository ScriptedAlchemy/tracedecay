/** The parts of a loaded addon that tell whether it is the one this release needs. */
type LoadedAddon = {
  readonly CodeEngine?: { readonly prototype: { readonly selectProjectCodeV1?: unknown; readonly declarationNames?: unknown; readonly indexRetained?: unknown } };
  readonly CHECKOUT_SOURCE_INPUTS?: number;
};
export function verifyEngineAddon({ CodeEngine, CHECKOUT_SOURCE_INPUTS }: LoadedAddon, { hosted = false } = {}) {
  if (typeof CodeEngine?.prototype.selectProjectCodeV1 !== 'function' ||
      typeof CodeEngine.prototype.declarationNames !== 'function' ||
      typeof CodeEngine.prototype.indexRetained !== 'function') {
    throw new Error('The code engine addon does not implement the worker indexing and selector contract');
  }
  if (hosted && CHECKOUT_SOURCE_INPUTS !== 2) {
    throw new Error('The code engine addon does not accept host-supplied checkout sources');
  }
}
