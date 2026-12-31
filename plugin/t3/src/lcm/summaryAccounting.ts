// How settings saves and lost requests are accounted for. Only another settings
// save invalidates a reviewed choice. A lost request counts against the save it
// was sent under, and the third such loss in a row stops summaries.
// plugin/t3/tla/summaryRecovery.tla.ts checks projectSummaries.ts with these rules.
export const maxFailuresInRow = 3;

type Save = { readonly changedAt?: unknown; readonly savedBy?: unknown };

/** Whether the save a reviewer saw is still the latest one. */
export const reviewHolds = (expectedSavedBy: string | null, savedBy: string | null) => expectedSavedBy === savedBy;

/** Whether these settings are the very save a request was sent under. A pause and enable starts another opt-in. */
export const sameSave = (settings: (Save & { readonly optIn?: unknown }) | undefined, request: Save | undefined, optIn: unknown) =>
  settings !== undefined && request !== undefined && settings.optIn === optIn &&
  settings.changedAt === request.changedAt && settings.savedBy === request.savedBy;

/** The failures in a row after a turn is skipped, and whether they stop summaries. */
export function afterSkip(failedInRow: number, counts: boolean) {
  const failed = failedInRow + Number(counts);
  return { failedInRow: failed, halts: counts && failed >= maxFailuresInRow };
}
