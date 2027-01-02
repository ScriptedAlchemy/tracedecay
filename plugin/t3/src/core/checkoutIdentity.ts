// Whether a lookup found the checkout a reader is bound to. A checkout replaced
// at the same path is another checkout, and nothing found is never the same.
// plugin/t3/tla/checkoutLookup.tla.ts checks boundReader() in engine.ts with these rules.
export const sameCheckout = (a: { readonly checkoutId: string }, b: { readonly checkoutId: string } | null | undefined) =>
  a.checkoutId === b?.checkoutId;

/**
 * Whether the next read has to look up the checkout a reader is bound to. Git was too slow to say at first. Any other
 * answer stands for good, also that there is none.
 */
export const unsettled = <Checkout>(binding: Checkout | null | undefined): binding is undefined => binding === undefined;
