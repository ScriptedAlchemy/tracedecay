export type DistrictSurvey = {
  readonly parcels: ReadonlyMap<string, number>;
  readonly streets: ReadonlyMap<string, { readonly row: number; readonly end: readonly number[] }>;
  readonly next: number;
};

export function districtPlan(paths: Iterable<string>): ReadonlyMap<string, number>;
export function districtSurvey(paths: Iterable<string>, options?: {
  previous?: DistrictSurvey;
  history?: readonly Iterable<string>[];
}): DistrictSurvey;
