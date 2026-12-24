/** One complete v1 artifact, raw fork capture or clean export, in UTF-8 bytes. */
export const maxAdoptionBytes = 64 * 1024 * 1024;

// A reader pages facts and summaries in 48,000-byte responses but always
// returns at least one row, so each row must fit one page with its envelope.
export const maxAdoptionRowBytes = 40_000;
