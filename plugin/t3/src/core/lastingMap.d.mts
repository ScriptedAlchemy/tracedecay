/** The lots, streets and hills of one repository, shared by its worktrees. */
export type LastingMap = { readonly stamp: string; readonly salt: string; readonly head: Readonly<Record<string, unknown>> };
export class MapRefused extends Error {
  readonly reason: 'newer' | 'damaged' | 'limit';
  constructor(reason: MapRefused['reason']);
}
export function packMap(map: LastingMap): string;
export function unpackMap(text: string): LastingMap;
export function broughtMap(checkout: string, allocation: string, others: number): LastingMap | undefined;
