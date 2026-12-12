#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs, promisify } from 'node:util';
import { FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

import { createReader } from './engine.mjs';
import { Analysis, CodeAnalysis, Decision, DecisionHistory, inspect, readImpact, remember } from './src/impact.ts';

const parseDecision = Schema.decodeUnknownSync(Decision);
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Decision));

const execute = promisify(execFile);
const identity = root => createHash('sha256').update(root).digest('hex');

// Git lists the main checkout first, including when called from a detached worktree.
// Keep the main checkout's existing project key and the reader's exact source identity.
async function projectRoot(workspaceRoot, signal) {
  const { stdout } = await execute('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain', '-z',
  ], {
    cwd: workspaceRoot, signal, timeout: 5000,
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
  });
  const paths = stdout.split('\0').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
  if (!paths[0] || !paths.includes(workspaceRoot))
    throw new FeatureProjectStorageError({ reason: 'invalid-input' });
  return realpath(paths[0]);
}

// Explicit adoption is separate from an inspection. A checkout's old revision is
// preserved alongside the new shared sequence, even when both started at one.
export async function adoptHistory({ root, history, signal }) {
  signal?.throwIfAborted();
  if (!history || history === ':memory:') throw new FeatureProjectStorageError({ reason: 'invalid-input' });
  const workspaceRoot = await realpath(root);
  const project = identity(await projectRoot(workspaceRoot, signal));
  const checkout = identity(workspaceRoot);
  if (checkout === project) throw new FeatureProjectStorageError({ reason: 'invalid-input' });
  const db = new DatabaseSync(await realpath(history));
  try {
    db.exec('BEGIN IMMEDIATE');
    const { latest } = db.prepare(`SELECT coalesce(max(revision), 0) AS latest
      FROM tracedecay_decisions WHERE project=?`).get(project);
    const old = db.prepare(`SELECT revision, path, record FROM tracedecay_decisions
      WHERE project=? ORDER BY revision`);
    let count = 0;
    const invalid = () => new FeatureProjectStorageError({ reason: 'invalid-record' });
    for (const row of old.iterate(checkout)) {
      signal?.throwIfAborted();
      let decision;
      try {
        decision = parseDecision(JSON.parse(row.record), { onExcessProperty: 'error' });
      } catch {
        throw invalid();
      }
      count++;
      if (decision.threadId !== null || decision.worktree !== checkout || decision.path !== row.path ||
          decision.checkoutRevision !== undefined || decision.revision !== row.revision ||
          row.revision !== count || !Number.isSafeInteger(latest + count)) throw invalid();
    }
    signal?.throwIfAborted();
    const moved = db.prepare(`UPDATE tracedecay_decisions
      SET project=?, revision=revision+?,
          record=json_set(record, '$.checkoutRevision', revision, '$.revision', revision+?)
      WHERE project=?`).run(project, latest, latest, checkout);
    if (moved.changes !== count) throw invalid();
    db.exec('COMMIT');
    return { moved: count, projectRevision: latest + count };
  } finally {
    // Closing an uncommitted SQLite transaction rolls back the entire adoption.
    db.close();
  }
}

export async function standalone({ root, history, path, symbol, note, signal }) {
  signal?.throwIfAborted();
  const request = Schema.decodeUnknownSync(readImpact.input)({ path, ...(symbol && { symbol }) });
  const workspaceRoot = await realpath(root);
  const primary = history ? await projectRoot(workspaceRoot, signal) : workspaceRoot;
  const projectId = identity(primary);
  const addon = resolve(import.meta.dirname, '../../bazel-bin/crates/tracedecay-engine-node/tracedecay_engine_node.node');
  signal?.throwIfAborted();
  const db = new DatabaseSync(history ?? ':memory:');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS tracedecay_decisions (
      project TEXT NOT NULL, revision INTEGER NOT NULL, path TEXT NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY (project, revision)
    ) STRICT`);
    if (primary !== workspaceRoot && db.prepare(
      'SELECT 1 FROM tracedecay_decisions WHERE project=? LIMIT 1',
    ).get(identity(workspaceRoot))) {
      // An older checkout-local history can have conflicting revisions. Never silently shadow it.
      throw new FeatureProjectStorageError({ reason: 'incompatible' });
    }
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
      const saved = db.prepare(`INSERT INTO tracedecay_decisions (project,revision,path,record)
        SELECT ?,?,?,? WHERE (SELECT coalesce(max(revision), 0) FROM tracedecay_decisions WHERE project=?)=?`)
        .run(projectId, record.revision, path, JSON.stringify(record), projectId, result.projectRevision);
      if (!saved.changes) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
      return yield* read;
    });
    return await Effect.runPromise(Effect.scoped(program), { signal });
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    allowPositionals: true, options: { history: { type: 'string' }, remember: { type: 'string' }, 'adopt-history': { type: 'boolean' } },
  });
  const adopt = values['adopt-history'];
  if (adopt && (positionals.length !== 1 || !values.history || values.remember !== undefined))
    throw new Error('Usage: standalone.mjs <linked checkout> --history file --adopt-history');
  if (!adopt && (positionals.length < 2 || positionals.length > 3))
    throw new Error('Usage: standalone.mjs <checkout> <relative path> [symbol] [--history file] [--remember text]');
  const [root, path, symbol] = positionals;
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const options = { root, history: values.history, signal: controller.signal };
  const result = adopt ? await adoptHistory(options) : await standalone({ ...options, path, symbol, note: values.remember });
  process.stdout.write(JSON.stringify(result) + '\n');
}
