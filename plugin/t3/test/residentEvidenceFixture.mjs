import { createHash } from 'node:crypto';

const scope = { environmentId: 'env', projectId: 'project', threadId: 'parent' };
const digest = fill => fill.repeat(64);
const observed = (threadId, itemId) => createHash('sha256')
  .update(JSON.stringify([scope.environmentId, scope.projectId, threadId, itemId])).digest('hex');
const file = (threadId, itemId, path, kind = 'file_change') =>
  ({ id: observed(threadId, itemId), kind, path, status: 'completed', at: '2026-12-01T00:00:00.000Z', checkoutId: null });
const resident = (id, files, parentId = null) =>
  ({ id, name: 'Builder', provider: 'p', parentId, link: parentId ? 'linked' : 'root', status: null, startedAt: null, endedAt: null, files });
const edit = (threadId, itemId, symbolIds) => ({
  itemId, run: { id: 'run-1', status: 'completed' }, action: 'update', previousPath: null, filePath: 'src/lib.rs',
  owner: { threadId, rootNodeId: 'root', toolNodeId: 'tool', providerThreadId: null, providerTurnId: null },
  hunks: [{ state: 'matched', before: [], after: [{ startLine: 1, endLine: 2 }],
    symbolChanges: [{ line: 1, startColumn: 0, endColumn: 4, symbolIds }] }],
});
const lineage = (threadId, edits) => ({
  filePath: 'src/lib.rs', revision: 'rev', sourceDigest: digest('a'),
  symbols: [
    { id: 'sym-load', name: 'load', qualifiedName: 'lib::load', startLine: 1, endLine: 3, startColumn: 0, endColumn: 1 },
    { id: 'sym-run', name: 'run', qualifiedName: 'lib::run', startLine: 5, endLine: 7, startColumn: 0, endColumn: 1 },
  ],
  edits: edits.map(([itemId, symbols]) => edit(threadId, itemId, symbols)),
  coverage: { history: 'complete', checkout: 'verified', symbols: 'complete', itemsScanned: edits.length, gaps: [] },
});
const history = threadId => ({
  state: 'ready', truncated: true, excerpts: [{ key: digest('c'), text: 'Please keep load pure.' }],
  summary: {
    scope: { ...scope, threadId }, checkout: digest('1'), interval: digest('2'), runId: 'run-1', ordinal: 0, policyVersion: 2,
    modelSelection: { instanceId: 'fixture', model: 'model' },
    coverage: { omittedMessages: 0, clippedMessages: 0, excludedMessages: 0, otherItems: 0 },
    sources: [{ key: digest('c'), messageId: 'm1', itemId: 'i1', runId: 'run-1', nodeId: null, ordinal: 0,
      digest: digest('d'), start: 0, end: 22, role: 'user', provenance: 'web' }],
    statements: [{ text: 'The user asked to keep load pure.', sourceKeys: [digest('c')] }],
    status: 'published', revision: digest('e'),
  },
});

export { scope, resident, file, lineage, history };
