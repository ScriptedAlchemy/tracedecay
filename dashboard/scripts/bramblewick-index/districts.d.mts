export type PackageSquare = { readonly lots: number; readonly side: number };
/**
 * The row where a folder is entered, and the innermost folder entered there. A `post`
 * marks the street of a folder's own files where its gate stands elsewhere.
 */
export type Entrance = { readonly path: string; readonly row: number; readonly post?: boolean };
/** A folder without files of its own has no rows. It may still hold a package's land. */
export type DistrictStreet = {
  readonly row?: number;
  /** First row past this folder's own run. */
  readonly limit?: number;
  readonly end?: readonly number[];
  /** Where this folder is entered, for good. A folder of folders shares the first gate inside it. */
  readonly gate?: number;
  /** The first row of its own files, if the folder was already entered elsewhere when they came. */
  readonly post?: number;
  /** The square of a package, on its first street. */
  readonly square?: { readonly row: number; readonly code: number };
  /** Spare rows held by a package, on the street of its root folder. */
  readonly land?: readonly number[];
  /** Every run of rows this folder's doors may use, as [first, past the last]. */
  readonly runs?: readonly (readonly number[])[];
  /** Lots of long departed files that the folder's next files take first. */
  readonly free?: readonly number[];
};
/** Blocks of `bandRows` rows, as [first, past the last, how far they rise]. */
export type Hill = readonly [first: number, end: number, rise: number];
export type DistrictSurvey = {
  /** One lot for every file. */
  readonly parcels: ReadonlyMap<string, number>;
  readonly streets: ReadonlyMap<string, DistrictStreet>;
  /** One entrance for every folder. Folders that begin on the same street share it. */
  readonly entrances: ReadonlyMap<string, Entrance>;
  /** The first row of a folder's own files, where no gate leads. */
  readonly posts: ReadonlyMap<string, number>;
  /** Raised ground. A block keeps the height it was first built at. */
  readonly hills: readonly Hill[];
  readonly next: number;
  /** Lots and streets kept for departed paths, longest gone first, by `key`. */
  readonly gone: ReadonlyMap<string, number>;
  readonly closed: ReadonlyMap<string, DistrictStreet>;
  /** Runs of rows that were given up and are built on before the town grows. */
  readonly freed: readonly (readonly number[])[];
  /** The most files ever present together. It bounds `gone`. */
  readonly peak: number;
};
/** A survey read back from storage, which names every path by its `key` and leaves entrances to be found again. */
export type SavedDistrictSurvey = Omit<DistrictSurvey, 'entrances' | 'posts'> & { readonly keyed: true };

export const streetDoors: number;
export const bandRows: number;
export const squareUnit: number;
export function parcelLand(parcel: number): { readonly slot: number; readonly square?: PackageSquare };
export function districtPlan(paths: Iterable<string>): ReadonlyMap<string, number>;
export function districtSurvey(paths: Iterable<string>, options?: {
  previous?: DistrictSurvey | SavedDistrictSurvey;
  history?: readonly Iterable<string>[];
  /** Names a departed path. It must stay the same for as long as the survey is retained. */
  key?: (path: string) => string;
  /** Departed names that still stand in another worktree. Their lots are never given up. */
  held?: (name: string) => boolean;
}): DistrictSurvey;
/** How many paths may hold lots before the ones gone longest give theirs up. */
export function lotLimit(peak: number): number;
export function inStreetOrder<E extends { readonly path: string; readonly folder: boolean }>(survey: DistrictSurvey, entries: E[]): E[];
export function neighbourhood(survey: DistrictSurvey, directory: string): {
  readonly row: number; readonly post?: boolean; readonly begins: readonly string[]; readonly district: string; readonly civic: boolean;
  readonly ways: readonly { readonly path: string; readonly entrance: Entrance }[]; readonly further: number;
  readonly beside: readonly { readonly path: string; readonly folder: boolean }[];
  readonly previous?: Entrance; readonly next?: Entrance;
} | undefined;
