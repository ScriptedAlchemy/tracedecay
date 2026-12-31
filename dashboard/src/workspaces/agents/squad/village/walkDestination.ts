// Whether a guided walk's destination still stands after the map changes. The
// square's own landmarks always do, and a project's gate does while the project
// is listed. A door stands on a street of the map, or on the focused page, which
// is read before its street is admitted. plugin/t3/tla/guidedWalk.tla.ts checks
// this rule against refreshes that land between the two.
export interface Reachable {
  readonly civic: ReadonlySet<string>;
  readonly gates: readonly string[];
  readonly streets: readonly { readonly sites: readonly { readonly key: string }[] }[];
  readonly focused: (to: string) => boolean;
}

export const destinationStands = (to: string, { civic, gates, streets, focused }: Reachable) =>
  civic.has(to) || gates.includes(to) || streets.some(street => street.sites.some(site => site.key === to)) || focused(to);
