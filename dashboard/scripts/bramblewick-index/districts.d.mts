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
};
export type DistrictSurvey = {
  readonly parcels: ReadonlyMap<string, number>;
  readonly streets: ReadonlyMap<string, DistrictStreet>;
  readonly next: number;
};

export const streetDoors: number;
export const bandRows: number;
export function parcelLand(parcel: number): { readonly slot: number; readonly square?: PackageSquare };
export function districtPlan(paths: Iterable<string>): ReadonlyMap<string, number>;
export function districtSurvey(paths: Iterable<string>, options?: {
  previous?: DistrictSurvey;
  history?: readonly Iterable<string>[];
}): DistrictSurvey;
