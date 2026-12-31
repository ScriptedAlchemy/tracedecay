// What a kept checkout listing is checked against. plugin/t3/tla/checkoutListing.tla.ts
// checks these rules while Git, the folders and the outside rules change.

/** Whether every observation matches the one it was kept with. */
export const sameStamps = <Stamp>(kept: readonly Stamp[], seen: readonly Stamp[]) => kept.length === seen.length && kept.every((stamp, at) => stamp === seen[at]);

/** Whether Git can list this folder entry by name. It describes a folder by the entries inside. */
export const listable = (entry: { isFile(): boolean; isSymbolicLink(): boolean }) => entry.isFile() || entry.isSymbolicLink();
