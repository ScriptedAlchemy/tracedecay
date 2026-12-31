// Whether a lookup found the checkout a reader is bound to. A checkout replaced
// at the same path is another checkout, and nothing found is never the same.
// plugin/t3/tla/checkoutLookup.tla.ts checks boundReader() in engine.mjs with it.
export const sameCheckout = (a, b) => a.checkoutId === b?.checkoutId;
