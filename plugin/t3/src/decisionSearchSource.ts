import type { PluginSearch, PluginSearchRequest } from '@t3tools/plugin-api/ui';
import { FeatureProjectStorageCursor } from '@t3tools/plugin-api/feature-project-storage';
import * as Schema from 'effect/Schema';
import { readDecisions } from './decisionSearchDefinition.ts';
import { Decision } from './impact.ts';

/** Results open in the live view of this screen, beside the thread that was searched. */
const pageId = 'tracedecay/workspace/bramblewick';
const maxResults = 10;
const maxTitleLength = 200, maxFileLength = 80;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const decodeCursor = Schema.decodeUnknownSync(FeatureProjectStorageCursor, { onExcessProperty: 'error' });
const isPath = Schema.is(Decision.fields.path);

export function decisionResultKey(path: string, revision: number) {
  const encoded = btoa(String.fromCharCode(...encoder.encode(path)))
    .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `decision:${revision}:p:${encoded}`;
}

export function readDecisionResultKey(key: string) {
  const match = /^decision:([1-9]\d*):p:([A-Za-z0-9_-]+)$/.exec(key);
  if (!match || key.length > 2048) return;
  const revision = Number(match[1]);
  if (!Number.isSafeInteger(revision)) return;
  try {
    const raw = atob(match[2]!.replaceAll('-', '+').replaceAll('_', '/'));
    const path = decoder.decode(Uint8Array.from(raw, char => char.charCodeAt(0)));
    if (isPath(path) && decisionResultKey(path, revision) === key) return { path, revision };
  } catch { /* Malformed route data is not a decision lookup. */ }
}

export function stableDecisionKey(path: string, revision: number) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `decision:${revision}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/** What was decided, as the person wrote it, and then the file it is about. T3 shows nothing else of a result. */
export function decisionTitle(note: string, path: string) {
  const file = path.length > maxFileLength ? `…${path.slice(1 - maxFileLength).toWellFormed()}` : path;
  const text = note.replace(/\s+/g, ' ').trim();
  const room = maxTitleLength - file.length - 3;
  return `${text.length > room ? text.slice(0, room - 1).toWellFormed() + '…' : text} · ${file}`;
}

export const searchDecisions: PluginSearch = async (request: PluginSearchRequest) => {
  const query = request.query.trim();
  if (request.signal.aborted || !query || request.limit <= 0) return { results: [] };
  if (request.scope.threadId === undefined)
    return { results: [], emptyMessage: 'Saved decisions are searched from a thread. Open a thread in this project, then search again.' };
  const limit = Math.min(request.limit, maxResults);
  let cursor;
  if (request.cursor !== undefined) {
    if (request.cursor.length > 4096) return { results: [] };
    try { cursor = decodeCursor(JSON.parse(request.cursor)); } catch { return { results: [] }; }
  }
  const response = await request.invoke(readDecisions, { query, limit, page: true, ...(cursor && { cursor }) });
  if (request.signal.aborted || !response.ok || response.value.state !== 'ready') return { results: [] };
  const results = response.value.decisions.slice(0, limit).map(({ path, revision, note }) => ({
    id: stableDecisionKey(path, revision),
    title: decisionTitle(note, path),
    destination: { pageId, resultKey: decisionResultKey(path, revision) },
  }));
  return { results, ...(response.value.next && { nextCursor: JSON.stringify(response.value.next) }) };
};
