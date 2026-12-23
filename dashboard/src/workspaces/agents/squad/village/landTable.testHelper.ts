import { claimLand, regionTable, type RegionTable } from './worldPlan.ts';

/** A coast on which these projects have already been surveyed, in this order. */
export const landTable = (ids: readonly string[], rows = 24): RegionTable =>
  ids.reduce((table, id) => claimLand(table, id, rows), regionTable(ids));
