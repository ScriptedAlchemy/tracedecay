import type * as Effect from 'effect/Effect';

type Checkout = { readonly root: string; readonly projectId: string; readonly checkoutId: string; readonly commonDirectory: string };
export type ClosedReason = 'missing' | 'outside' | 'not-initialised' | 'unproven' | 'worktree' | 'unreadable' | 'limit' | 'bare' | 'not-listed';
/** Whether the project leaves out the checkout at a canonical path. */
export type Withheld = (path: string) => boolean;
export type MemberProof = { readonly checkout?: Checkout; readonly closed?: ClosedReason };
export type MemberRow = MemberProof & { readonly path: string; readonly kind: 'repository' | 'submodule' };

export const maxMembers: number;
export const maxFolderFiles: number;
/** `repository` is the physical Git folder that a checkout shares with its worktrees. */
export type CheckoutMark = { readonly id: string; readonly repository: string; readonly linked?: true };
export function checkoutMark(checkout: Pick<Checkout, 'root' | 'commonDirectory'>): Effect.Effect<CheckoutMark, Error>;
export function proveMember(root: string, path: string): Effect.Effect<MemberProof, Error>;
export function isBare(folder: string): Effect.Effect<boolean, Error>;
export function tracksInside(root: string, directory: string): Effect.Effect<boolean, Error>;
export function submodulePaths(root: string): Effect.Effect<ReadonlySet<string>, Error>;
export function withheldCheckouts(project: string, base?: string): Effect.Effect<Withheld, Error>;
export function localExclusions(project: string, base?: string): Effect.Effect<Withheld | undefined, Error>;
export function submoduleCheckout(root: string, steps: readonly string[], withheld: Withheld | undefined): Effect.Effect<Checkout | null, Error>;
export function dropMemberFiles(paths: Set<string>, members: ReadonlyMap<string, unknown>): void;
export function insideMember(path: string, members: ReadonlyMap<string, unknown>): boolean;
export function ownSample<File extends { readonly path: string }>(root: string, files: readonly File[], withheld: Withheld | undefined): Effect.Effect<File[], Error>;
type CheckoutIndex = { modules: Set<string>; tracked: string[] };
export function checkoutIndex(root: string): Effect.Effect<CheckoutIndex, Error>;
export function checkoutMembers(root: string, withheld: Withheld | undefined, untracked?: Iterable<string>, index?: CheckoutIndex): Effect.Effect<{ readonly rows: readonly MemberRow[]; readonly partial: boolean }, Error>;
export function folderCensus(root: string, withheld: Withheld | undefined, limits?: { readonly files: number; readonly entries: number }): Effect.Effect<{ readonly files: readonly string[]; readonly empty: readonly string[]; readonly limited: boolean; readonly rows: readonly MemberRow[] }, Error>;
