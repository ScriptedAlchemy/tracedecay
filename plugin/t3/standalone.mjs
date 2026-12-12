#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { createReader } from './engine.mjs';
import { Analysis, CodeAnalysis, Decision, DecisionHistory, inspect, readImpact, remember } from './src/impact.ts';

const parseDecision = Schema.decodeUnknownSync(Decision);
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision));

export async function standalone({ root, history, path, symbol, note, signal }) {
  signal?.throwIfAborted();
  const request = Schema.decodeUnknownSync(readImpact.input)({ path, ...(symbol && { symbol }) });
  const workspaceRoot = await realpath(root);
  const projectId = createHash('sha256').update(workspaceRoot).digest('hex');
  const addon = resolve(import.meta.dirname, '../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
  signal?.throwIfAborted();
  const db = new DatabaseSync(history ?? ':memory:');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tracedecay_decisions (
      project TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY (project, revision)
    ) STRICT`);
    // The collection revision and the path's records must come from the same SQLite snapshot.
    const list = db.prepare(`SELECT latest.revision AS projectRevision, recent.revision, recent.record
      FROM (SELECT coalesce(max(revision), 0) AS revision FROM tracedecay_decisions WHERE project=?) latest
      LEFT JOIN (SELECT revision, record FROM tracedecay_decisions WHERE project=? AND path=?
        ORDER BY revision DESC LIMIT 5) recent ON true
      ORDER BY recent.revision DESC`);
    const decisions = {
      read: path => Effect.gen(function* () {
        const rows = list.all(projectId, projectId, path);
        const items = [];
        const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
        for (const row of rows.slice(0, 4)) {
          if (row.record === null) break;
          const item = yield* decodeRecord(row.record).pipe(Effect.mapError(invalid));
          if (row.revision !== item.revision) return yield* invalid();
          items.push(item);
        }
        return { revision: rows[0].projectRevision, more: rows.length > 4, items };
      }),
    };
    const program = Effect.gen(function* () {
      const reader = yield* Effect.acquireRelease(
        Effect.try(() => createReader({ workspaceRoot, projectId }, addon)).pipe(Effect.orElseSucceed(() => null)),
        reader => Effect.sync(() => reader?.close()),
      );
      const read = inspect(request).pipe(
        Effect.provideService(DecisionHistory, decisions),
        Effect.provideService(CodeAnalysis, {
          read: input => reader ? Effect.tryPromise(() => reader.query(null, input)).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Analysis)),
            Effect.orElseSucceed(() => ({ state: 'unavailable' })),
          ) : Effect.succeed({ state: 'unavailable' }),
        }),
      );
      const result = yield* read;
      if (note === undefined) return result;
      if (!history || result.analysis.state !== 'ready')
        return yield* Effect.fail(new Error('Saving a decision requires --history and an indexed source.'));
      const { digest, worktree } = result.analysis;
      const input = Schema.decodeUnknownSync(remember.input)({
        path, digest, worktree, note, projectRevision: result.projectRevision,
      });
      const record = parseDecision({ ...input, revision: result.projectRevision + 1,
        threadId: null, authoredAt: new Date().toISOString() });
      signal?.throwIfAborted();
      db.prepare('INSERT INTO tracedecay_decisions (project,revision,path,record) VALUES (?,?,?,?)')
        .run(projectId, record.revision, path, JSON.stringify(record));
      return yield* read;
    });
    return await Effect.runPromise(Effect.scoped(program), { signal });
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { history: { type: 'string' }, remember: { type: 'string' } },
  });
  if (positionals.length < 2 || positionals.length > 3)
    throw new Error('Usage: standalone.mjs <checkout> <relative path> [symbol] [--history file] [--remember text]');
  const [root, path, symbol] = positionals;
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const result = await standalone({ root, path, symbol, history: values.history, note: values.remember, signal: controller.signal });
  process.stdout.write(JSON.stringify(result) + '\n');
}
