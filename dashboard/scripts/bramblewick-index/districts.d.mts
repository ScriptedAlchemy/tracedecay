export type PackageSquare = { readonly lots: number; readonly side: number };
export type DistrictStreet = {
  readonly row: number;
  /** First row past this folder's own run. */
  readonly limit: number;
  readonly end: readonly number[];
  /** The square on a package's first street. */
  readonly square?: { readonly row: number; readonly code: number };
  /** Spare rows held by a package, on the street of its root folder. */
  readonly land?: readonly number[];
  /** Every run of rows this folder's doors may use, as [first, past the last]. */
  readonly runs?: readonly (readonly number[])[];
  /** Lots wider than one door, as [slot, width]. */
  readonly wide?: readonly (readonly number[])[];
  /** Lots of long departed files that the folder's next files take first. */
  readonly free?: readonly number[];
};
export type DistrictSurvey = {
  readonly parcels: ReadonlyMap<string, number>;
  readonly streets: ReadonlyMap<string, DistrictStreet>;
  readonly next: number;
  /** Lots and streets kept for departed paths, longest gone first, by `key`. */
  readonly gone: ReadonlyMap<string, number>;
  readonly closed: ReadonlyMap<string, DistrictStreet>;
  /** Runs of rows that were given up and are built on before the town grows. */
  readonly freed: readonly (readonly number[])[];
  /** The most paths ever present together. It bounds `gone`. */
  readonly peak: number;
};
/** A survey read back from storage, which names every path by its `key`. Earlier releases saved no departures. */
export type SavedDistrictSurvey = Pick<DistrictSurvey, 'parcels' | 'streets' | 'next'> & Partial<DistrictSurvey> & { readonly keyed: true };

export const streetDoors: number;
export const bandRows: number;
export function parcelLand(parcel: number): { readonly slot: number; readonly square?: PackageSquare };
export function districtPlan(paths: Iterable<string>): ReadonlyMap<string, number>;
export function districtSurvey(paths: Iterable<string>, options?: {
  previous?: DistrictSurvey | SavedDistrictSurvey;
  history?: readonly Iterable<string>[];
  /** Names a departed path. It must stay the same for as long as the survey is retained. */
  key?: (path: string) => string;
}): DistrictSurvey;
