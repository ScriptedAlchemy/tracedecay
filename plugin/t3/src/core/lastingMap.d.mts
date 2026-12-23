/** The lots, streets and hills of one repository, shared by its worktrees. */
export type LastingMap = { readonly stamp: string; readonly salt: string; readonly head: Readonly<Record<string, unknown>> };
export class MapRefused extends Error {
  readonly reason: 'newer' | 'damaged' | 'limit';
  constructor(reason: MapRefused['reason']);
}
export function packMap(map: LastingMap): string;
export function unpackMap(text: string): LastingMap;
export function broughtMap(checkout: string, allocation: string): LastingMap | undefined;
/** Why this release may not read, extend or replace a saved head. */
export function problemOf(head: unknown): 'newer' | 'damaged' | undefined;
/** The stamps of a readable head's parts. */
export function partsOf(head: unknown): string[];
