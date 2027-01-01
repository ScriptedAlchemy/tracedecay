import { createHash } from 'node:crypto';

/** The SHA-256 of these bytes, or of this text in UTF-8, in hex. */
export const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
/** The digest of a value's JSON. For a text that includes its quotes, so it differs from `digest` of the same text. */
export const jsonDigest = (value: unknown) => digest(JSON.stringify(value));
