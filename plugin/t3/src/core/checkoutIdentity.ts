// Whether a lookup found the checkout a reader is bound to. A checkout replaced
// at the same path is another checkout, and nothing found is never the same.
// plugin/t3/tla/checkoutLookup.tla.ts checks boundReader() in engine.ts with it.
export const sameCheckout = (a: { readonly checkoutId: string }, b: { readonly checkoutId: string } | null | undefined) =>
  a.checkoutId === b?.checkoutId;
