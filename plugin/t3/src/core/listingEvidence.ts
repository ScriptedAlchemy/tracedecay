// What a kept checkout listing is checked against. plugin/t3/tla/checkoutListing.tla.ts
// checks these rules while Git, the folders and the outside rules change.

/** Whether every observation matches the one it was kept with. */
export const sameStamps = <Stamp>(kept: readonly Stamp[], seen: readonly Stamp[]) => kept.length === seen.length && kept.every((stamp, at) => stamp === seen[at]);

/**
 * What to do with a kept listing. Other outside rules can change what Git lists anywhere, so Git lists again. A changed
 * folder only needs a look at its own entries.
 */
export const afterLook = <Rule, Stamp>(
  kept: { readonly rules: readonly Rule[]; readonly stamps: readonly Stamp[] },
  seen: { readonly rules: readonly Rule[]; readonly folders: readonly Stamp[] },
) => !sameStamps(kept.rules, seen.rules) ? 'list-again' as const : sameStamps(kept.stamps, seen.folders) ? 'holds' as const : 'mend' as const;

/**
 * Whether a new listing may be kept: nothing it was made from changed since before Git started. Deleting an outside
 * rule leaves no change time, so those are compared too. `seen` can hold more rules, which Git found in the checkout.
 */
export const mayKeep = <Rule>(before: readonly Rule[], seen: readonly Rule[], foldersChanged: boolean) =>
  !foldersChanged && sameStamps(before, seen.slice(0, before.length));

/** Whether Git can list this folder entry by name. It describes a folder by the entries inside. */
export const listable = (entry: { isFile(): boolean; isSymbolicLink(): boolean }) => entry.isFile() || entry.isSymbolicLink();
