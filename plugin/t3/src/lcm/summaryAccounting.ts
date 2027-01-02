// How settings saves and lost requests are accounted for. Only another settings
// save invalidates a reviewed choice. A lost request counts against the save it
// was sent under, and the third such loss in a row stops summaries.
// plugin/t3/tla/summaryRecovery.tla.ts checks projectSummaries.ts with these rules.
export const maxFailuresInRow = 3;

type Save = { readonly changedAt?: unknown; readonly savedBy?: unknown };

/** Whether the save a reviewer saw is still the latest one. */
export const reviewHolds = (expectedSavedBy: string | null, savedBy: string | null) => expectedSavedBy === savedBy;

type Turn = { readonly status: string; readonly optIn?: unknown };
/** Whether a turn still waits for its summary under this opt-in. A published or skipped turn is done. */
export const turnWaits = <Record extends Turn>(record: Record | undefined, optIn: unknown): record is Extract<Record, { readonly status: 'prepared' }> =>
  record !== undefined && record.status === 'prepared' && record.optIn === optIn;

/** Whether an earlier attempt marked this turn's request as sent. It may have been charged, so it is never sent again. */
export const wasSent = (record: { readonly sentBy?: unknown }) => record.sentBy !== undefined;

/** The save that a lost answer counts against: the one its request was sent under, not the one in force now. */
export const sentUnder = <Sent>(record: { readonly sentBy?: unknown; readonly sentSettings?: Sent | undefined }, settings: Sent) =>
  wasSent(record) ? record.sentSettings : settings;

/** Whether these settings are the very save a request was sent under. A pause and enable starts another opt-in. */
export const sameSave = (settings: (Save & { readonly optIn?: unknown }) | undefined, request: Save | undefined, optIn: unknown) =>
  settings !== undefined && request !== undefined && settings.optIn === optIn &&
  settings.changedAt === request.changedAt && settings.savedBy === request.savedBy;

/** The failures in a row after a turn is skipped, and whether they stop summaries. */
export function afterSkip(failedInRow: number, counts: boolean) {
  const failed = failedInRow + Number(counts);
  return { failedInRow: failed, halts: counts && failed >= maxFailuresInRow };
}
