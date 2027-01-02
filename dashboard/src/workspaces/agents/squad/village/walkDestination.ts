// Whether a guided walk's destination still stands after the map changes. The
// square's own landmarks always do, and a project's gate does while the project
// is listed. A door stands on a street of the map, or on the focused page, which
// is read before its street is admitted. plugin/t3/tla/guidedWalk.tla.ts checks
// these rules against refreshes that land between the two.
export interface Reachable {
  readonly civic: ReadonlySet<string>;
  readonly gates: readonly string[];
  readonly streets: readonly { readonly sites: readonly { readonly key: string }[] }[];
  readonly focused: (to: string) => boolean;
}

/** Whether a walk goes on after the map changed. It ends when its destination is gone or its journey was lost. */
export const walkGoesOn = (lost: boolean, waiting: boolean, to: string, reachable: Reachable) =>
  !lost && (destinationStands(to, reachable) || waiting);

export const destinationStands = (to: string, { civic, gates, streets, focused }: Reachable) =>
  civic.has(to) || gates.includes(to) || streets.some(street => street.sites.some(site => site.key === to)) || focused(to);
