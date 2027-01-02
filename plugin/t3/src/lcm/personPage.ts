/** A tool page can stop inside a host page. Resume after the last inspected record, not at the next host page. */
export function personContinuation(cursor: string | null, nextCursor: string | null, offset: number, size: number) {
  if (offset < size) return { cursor, offset };
  return nextCursor === null ? null : { cursor: nextCursor, offset: 0 };
}

/** A new input can land before the continuation, so never resume at an older revision. */
export const personRevisionHolds = (cursorRevision: string | undefined, revision: string) =>
  cursorRevision === undefined || cursorRevision === revision;
