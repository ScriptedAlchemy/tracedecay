import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from '@rstest/core';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage, FeatureProjectStorageCommit, FeatureProjectStorageError } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { EnvironmentId, ProjectId, ThreadId } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Fiber from 'effect/Fiber';
import * as Schema from 'effect/Schema';
import { boatChecks, Decision, readImpact, remember } from '../../src/impact.ts';
import { impact } from '../../src/impactHost.ts';

const path = 'src/lib.rs';
// A test double supplies only the members the operation under test reads.
const double = <Service>(members: Partial<Service>) => members as Service;
type Invocation = typeof FeatureInvocation.Service;
type Evidence = typeof FeatureEvidence.Service;
type Workspace = Effect.Success<Evidence['readWorkspace']>;
type LinkedRead = Evidence['readLinkedPullRequest'];
const scope = {
  environmentId: EnvironmentId.make('environment'), projectId: ProjectId.make('project'), threadId: ThreadId.make('thread'),
};
const workspace = double<Workspace>({ scope, cwd: '/linked-checkout', workspaceRoot: '/project', worktreePath: '/linked-checkout' });
const head = 'd'.repeat(40);
const worktree = 'b'.repeat(64);
const digest = 'a'.repeat(64);
const entry = { path, name: 'target', line: 1 };
const ready = {
  state: 'ready', path, worktree, digest, sourceDigest: digest, generation: '1',
  head, reused: false, selection: 'symbol', symbols: [entry], callers: [], tests: [],
  coverage: {
    state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
    filesListed: 1, filesIndexed: 1, filesPartial: 0, filesUnsupported: 0,
    edgeAbstentions: 0, testProviderState: 'unavailable', testAttributionLimited: true, resultLimitReached: false,
  },
  omitted: 0,
};
const author = { threadId: scope.threadId, authoredAt: '2026-12-01T00:00:00Z' };
const citation = { path, worktree, digest, note: 'Keep the public API stable.' };
const saved = { ...citation, ...author, revision: 3 };
const prefix = `${path.length}/${path}/`;
const record = (value: typeof saved) => ({
  key: prefix + String(Number.MAX_SAFE_INTEGER - value.revision).padStart(16, '0'),
  schemaVersion: 1, value,
});

type Page = { records: ReturnType<typeof record>[]; revision: number; complete: boolean };
type Options = {
  queryProjectWorker?: Invocation['queryProjectWorker'] | undefined; records?: Page['records']; revision?: number;
  complete?: boolean; storageError?: FeatureProjectStorageError; readPage?: () => Page;
  readWorkspace?: Evidence['readWorkspace']; readLinkedPullRequest?: LinkedRead; serviceScope?: typeof scope;
  readWorkspaceWithRepositories?: Evidence['readWorkspaceWithRepositories'];
};
function impactRequest(input: unknown, {
  queryProjectWorker, records = [], revision = 0, complete = true, storageError,
  readPage = () => ({ records, revision, complete }),
  readWorkspace = Effect.succeed(workspace), readLinkedPullRequest, serviceScope = scope, readWorkspaceWithRepositories,
}: Options = {}) {
  const request = Schema.decodeUnknownSync(readImpact.input)(input);
  const invocation = double<typeof FeatureServiceInvocation.Service>({
    scope: { type: 'thread', ...serviceScope }, principal: { sessionId: 'test' },
  });
  let reads = 0;
  return impact.handle(request).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({ scope, ...(queryProjectWorker && { queryProjectWorker }) })),
    Effect.provideService(FeatureEvidence, double<Evidence>({
      readWorkspace, ...(readLinkedPullRequest && { readLinkedPullRequest }),
      ...(readWorkspaceWithRepositories && { readWorkspaceWithRepositories }),
    })),
    Effect.provideService(FeatureProjectStorage, double<typeof FeatureProjectStorage.Service>({
      list: (id, query) => Effect.gen(function* () {
        assert.equal(yield* FeatureServiceInvocation, invocation);
        assert.equal(id, 'decisions');
        assert.deepEqual(query, { prefix, limit: reads++ === 0 ? 4 : 1 });
        if (storageError) return yield* Effect.fail(storageError);
        return double<Effect.Success<ReturnType<typeof FeatureProjectStorage.Service['list']>>>(readPage());
      }),
    })),
    Effect.provideService(FeatureServiceInvocation, invocation),
  // The handler's optional host services are not under test.
  ) as Effect.Effect<typeof readImpact.output.Type, unknown>;
}

const runImpact = (...args: Parameters<typeof impactRequest>) => Effect.runPromise(impactRequest(...args));

test('closing the host scope interrupts a pending impact read and runs its finalizer', async () => {
  let released = false;
  const queryProjectWorker = () => Effect.never.pipe(
    Effect.onInterrupt(() => Effect.sync(() => { released = true; })),
  );
  const pending = await Effect.runPromise(impactRequest({ path }, { queryProjectWorker }).pipe(
    Effect.forkScoped({ startImmediately: true }), Effect.scoped,
  ));
  assert.ok(Exit.hasInterrupts(await Effect.runPromise(Fiber.await(pending))));
  assert.equal(released, true);
});

test('hosted impact opens code and cited decisions with optional PR checks', async () => {
  const linkKey = { host: 'github.com', repository: 'example/project', number: 17 };
  const changed = { ...saved, revision: 2, digest: 'c'.repeat(64) };
  const other = { ...saved, revision: 1, worktree: 'e'.repeat(64) };
  const result = await runImpact({ path, symbol: 'target', linkedPullRequest: linkKey }, {
    records: [saved, changed, other].map(record), revision: 3, complete: false,
    readWorkspace: Effect.succeed({ ...workspace, linkedPullRequestRevision: 'checks-1' }),
    queryProjectWorker: (worker, resource, input) => {
      assert.equal(worker, 'project');
      assert.equal(resource, 'engine');
      assert.deepEqual(input, { path, symbol: 'target' });
      return Effect.succeed(ready);
    },
    readLinkedPullRequest: query => Effect.succeed(double<Effect.Success<ReturnType<LinkedRead>>>(({
      detail: {
        part: 'detail', linkKey, revision: 'checks-1', observedAt: new Date(122).toISOString(),
        head: { _tag: 'reported', sha: head }, base: { _tag: 'unknown' },
        value: { state: 'open', headSha: head, headBranch: 'feature', baseBranch: 'main', observedAt: 122 },
      },
      activity: {
        part: 'activity', linkKey, revision: 'checks-1', observedAt: new Date(121).toISOString(),
        value: { comments: [], commentCount: 0, commentsTruncated: false, reviewThreads: [], commits: [] },
      },
      checks: {
        part: 'checks', linkKey, revision: 'checks-1', observedAt: new Date(123).toISOString(),
        head: { _tag: 'unknown' }, base: { _tag: 'unknown' }, currentHead: { _tag: 'unknown' }, headCurrency: 'unknown',
        value: {
          state: 'open', observedAt: 123,
          checks: [{ name: 'verify', status: 'failure' }, { name: 'other', status: 'pending', placeholder: true }],
        },
      },
    } as Record<string, object>)[query.part] ?? {})),
  });
  assert.deepEqual(Schema.decodeUnknownSync(readImpact.output)(result), {
    analysis: ready, projectRevision: 3, more: true,
    decisions: [
      { ...saved, source: 'matching' }, { ...changed, source: 'changed' }, { ...other, source: 'other-worktree' },
    ],
    linkedChecks: {
      state: 'observed', linkKey, revision: 'checks-1', pullRequestState: 'open', headSha: head,
      headRef: 'feature', baseRef: 'main', observedAt: 123, detailObservedAt: 122,
      parts: [
        { part: 'detail', state: 'observed', observedAt: 122 },
        { part: 'activity', state: 'observed', observedAt: 121 },
        { part: 'checks', state: 'observed', observedAt: 123 },
      ],
      // The checks reply names no commit, so the detail head is not borrowed for it.
      comparedToLocalCommit: 'same', checksCommit: null, checksBase: null,
      checksTargetCommit: 'unknown', checksMatchHead: 'unknown',
      counts: [{ status: 'failure', count: 1 }], checksHidden: true,
      attention: [{ name: 'verify', status: 'failure' }], approvals: null,
      activity: {
        commentCount: 0, commentsShown: 0, commentsTruncated: false,
        reviewThreadsTruncated: null, reviewThreadsShown: 0, commitCount: 0, commits: [],
      },
      incomplete: true, coverage: 'partial',
    },
  });
  assert.deepEqual(Schema.decodeUnknownSync(boatChecks.output)(result.linkedChecks), result.linkedChecks);
});

test('impact withholds a retracted decision while linked checks are pending', { timeout: 10000 }, async () => {
  const linkedPullRequest = { host: 'github.com', repository: 'example/project', number: 17 };
  for (const retract of [false, true]) {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let page = { records: [record(saved)], revision: 3, complete: true };
    const options: Options = {
      queryProjectWorker: () => Effect.succeed(ready),
      readPage: () => page,
      readWorkspace: Effect.succeed({ ...workspace, linkedPullRequestRevision: 'checks-1' }),
      readLinkedPullRequest: ({ part }: { part: string }) => part !== 'checks'
        ? Effect.fail(new FeatureEvidenceError({ reason: 'unavailable' }))
        : Effect.promise(async () => {
          started.resolve();
          await resume.promise;
          return { part, linkKey: linkedPullRequest, revision: 'checks-1', observedAt: new Date(123).toISOString(),
            head: { _tag: 'unknown' }, base: { _tag: 'unknown' }, currentHead: { _tag: 'unknown' },
            headCurrency: 'unknown', value: { state: 'open', checks: [] } };
        }),
    };
    const pending = runImpact({ path, linkedPullRequest }, options);
    await started.promise;
    if (retract) page = { records: [], revision: 4, complete: true };
    resume.resolve();
    if (retract) {
      await assert.rejects(pending, error => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
      const fresh = await runImpact({ path }, options);
      assert.equal(fresh.projectRevision, 4);
      assert.deepEqual(fresh.decisions, []);
    } else {
      const result = await pending;
      assert.equal(result.linkedChecks?.state, 'observed');
      assert.equal(result.projectRevision, 3);
      assert.deepEqual(result.decisions, [{ ...saved, source: 'matching' }]);
    }
  }
});

test('the final workspace read cannot hide a concurrent decision retraction without a linked PR', async () => {
  let page = { records: [record(saved)], revision: 3, complete: true };
  let observations = 0;
  await assert.rejects(runImpact({ path }, {
    readPage: () => page,
    readWorkspace: Effect.sync(() => {
      if (++observations === 2) page = { records: [], revision: 4, complete: true };
      return workspace;
    }),
  }), error => error instanceof FeatureProjectStorageError && error.reason === 'conflict');
});

test('unavailable worker evidence leaves a readable citation with unverified freshness', async () => {
  for (const queryProjectWorker of [undefined, () => Effect.succeed({ ...ready, path: 'src/other.rs' })]) {
    const result = await runImpact({ path }, { queryProjectWorker, records: [record(saved)], revision: 3 });
    assert.deepEqual(Schema.decodeUnknownSync(readImpact.output)(result), {
      analysis: { state: 'unavailable' }, projectRevision: 3, more: false,
      decisions: [{ ...saved, source: 'unavailable' }],
    });
  }
});

test('impact in a folder of several repositories asks for one and reads a named one by its ID', async () => {
  const repositories = ['api', 'web'].map(id => ({ id, name: id, root: `/plain-folder/${id}` }));
  const folder = double<Workspace>({ scope, cwd: '/plain-folder', workspaceRoot: '/plain-folder', worktreePath: null, repositories });
  const asked: (string | undefined)[] = [];
  // The engine names each repository's checkout by its root, and a citation names that checkout.
  const web = { ...ready, worktree: createHash('sha256').update('/plain-folder/web').digest('hex') };
  const cited = { ...saved, worktree: web.worktree };
  const options = {
    records: [record(cited)], revision: 3, readWorkspaceWithRepositories: Effect.succeed(folder),
    queryProjectWorker: ((_worker: string, _resource: string, _input: unknown, id?: string) => {
      asked.push(id);
      return Effect.succeed(web);
    }) as Invocation['queryProjectWorker'],
  };
  assert.deepEqual(await runImpact({ path }, options), {
    analysis: { state: 'repository-required' }, projectRevision: 3, more: false, decisions: [{ ...cited, source: 'unavailable' }],
  });
  assert.deepEqual(asked, []);
  const named = await runImpact({ path, repository: 'web' }, options);
  assert.equal(named.analysis.state, 'ready');
  assert.deepEqual(named.decisions, [{ ...cited, source: 'matching' }]);
  assert.deepEqual(asked, ['web']);
  await assert.rejects(runImpact({ path, repository: 'withdrawn' }, options), { _tag: 'FeatureEvidenceError', reason: 'invalid-scope' });
  assert.deepEqual(asked, ['web']);
});

test('hosted impact fails closed on malformed or misfiled citations and preserves storage failures', async () => {
  const invalidRecords = [
    record({ ...saved, revision: 0 }),
    record({ ...saved, revision: 4 }),
    record({ ...saved, path: 'src/other.rs' }),
    record({ ...saved, digest: 'malformed' }),
    { ...record(saved), key: prefix + '1' },
  ];
  for (const invalid of invalidRecords) {
    await assert.rejects(runImpact({ path }, { records: [invalid], revision: 3 }), error => {
      assert.ok(error instanceof FeatureProjectStorageError);
      assert.equal((Schema.encodeSync(readImpact.error)(error) as { reason: string }).reason, 'invalid-record');
      return true;
    });
  }
  const storageError = new FeatureProjectStorageError({ reason: 'unavailable' });
  await assert.rejects(runImpact({ path }, { storageError }), error => error === storageError);
});

test('impact checks the thread and storage scope before reading and again before returning evidence', async () => {
  let queries = 0;
  const queryProjectWorker = () => Effect.sync(() => { queries++; return ready; });
  const foreign = { ...scope, projectId: ProjectId.make('other') };
  await assert.rejects(runImpact({ path }, { serviceScope: foreign, queryProjectWorker }), { reason: 'invalid-scope' });
  for (const mismatch of [
    { scope: foreign },
    { scope: { ...scope, threadId: ThreadId.make('other') } },
    { scope: { ...scope, environmentId: EnvironmentId.make('other') } },
    { cwd: workspace.workspaceRoot },
  ]) {
    const wrong = { ...workspace, ...mismatch };
    const before = queries;
    await assert.rejects(runImpact({ path }, { readWorkspace: Effect.succeed(wrong), queryProjectWorker }),
      { reason: 'invalid-scope' });
    assert.equal(queries, before);
    let first = true;
    const readWorkspace = Effect.sync(() => {
      if (!first) return wrong;
      first = false;
      return workspace;
    });
    await assert.rejects(runImpact({ path }, { readWorkspace, queryProjectWorker }), { reason: 'stale' });
    assert.equal(queries, before + 1);
  }
});

test('hosted impact rejects an archived scope and a checkout changed during the read', async () => {
  const changes: [Workspace, reason: string][] = [
    [{ ...workspace, threadArchived: true }, 'invalid-scope'],
    [{ ...workspace, worktreePath: '/different-checkout' }, 'stale'],
  ];
  for (const [laterWorkspace, reason] of changes) {
    let reads = 0;
    const readWorkspace = Effect.sync(() => reason === 'invalid-scope' || reads++ > 0 ? laterWorkspace : workspace);
    await assert.rejects(runImpact({ path }, { readWorkspace }), error => {
      assert.ok(error instanceof FeatureEvidenceError);
      assert.equal(error.reason, reason);
      return true;
    });
  }
});

test('impact and remember retain the hosted revision and citation schema bounds', () => {
  const report = { analysis: { state: 'unavailable' }, more: false, decisions: [] };
  const multibyte = 'é'.repeat(100) + '/' + 'é'.repeat(90) + '.ts';
  assert.ok(Schema.is(readImpact.input)({ path: multibyte }));
  assert.ok(Schema.is(remember.input)({ ...citation, path: multibyte, projectRevision: 0 }));
  assert.ok(Schema.is(Decision)({ ...saved, path: multibyte }));
  const validRevision = Schema.is(FeatureProjectStorageCommit.fields.expectedRevision);
  for (const revision of [0, 1, Number.MAX_SAFE_INTEGER, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const valid = validRevision(revision);
    assert.equal(Schema.is(readImpact.output)({ ...report, projectRevision: revision }), valid);
    assert.equal(Schema.is(remember.input)({ ...citation, projectRevision: revision }), valid);
    assert.equal(Schema.is(Decision)({ ...saved, revision }), valid);
  }
  assert.equal(Schema.is(readImpact.input)({ path: 'src/../lib.rs' }), false);
  assert.equal(Schema.is(readImpact.input)({ path, symbol: 'a'.repeat(257) }), false);
  assert.equal(Schema.is(readImpact.output)({ ...report, projectRevision: 3, decisions: [saved] }), false);
  assert.equal(Schema.is(remember.input)({ ...citation, note: '   ', projectRevision: 0 }), false);

  const receipt = { decisionRevision: saved.revision };
  assert.deepEqual(Schema.decodeUnknownSync(remember.output)(receipt), receipt);
  assert.equal(Schema.is(remember.output)(saved), false);
});

test('impact reads the repository it is given and never shows another checkout', async () => {
  const root = '/project/nested', repository = 'nested-id';
  const held = { ...ready, worktree: createHash('sha256').update(root).digest('hex') };
  const registered = (repositories: { id: string; name: string; root: string }[]) =>
    Effect.succeed(double<Workspace>({ ...workspace, repositories }));
  const nested = [{ id: 'other-id', name: 'other', root: '/project/other' }, { id: repository, name: 'nested', root }];
  const asked: unknown[][] = [];
  const answer = (value: unknown): Invocation['queryProjectWorker'] => (...args) => {
    asked.push(args);
    return Effect.succeed(value as typeof held);
  };
  const read = (value: unknown, readWorkspaceWithRepositories?: Evidence['readWorkspace']) =>
    runImpact({ path, symbol: 'target', repository }, { queryProjectWorker: answer(value), ...(readWorkspaceWithRepositories && { readWorkspaceWithRepositories }) });

  assert.deepEqual((await read(held, registered(nested))).analysis, held);
  assert.deepEqual(asked, [['project', 'engine', { path, symbol: 'target' }, repository]]);
  // The worker answered for the thread's own checkout.
  assert.deepEqual((await read(ready, registered(nested))).analysis, { state: 'unavailable' });

  asked.length = 0;
  const refused = (reason: string) => (error: unknown) => error instanceof FeatureEvidenceError && error.reason === reason;
  await assert.rejects(read(held, registered(nested.slice(0, 1))), refused('invalid-scope'));
  // T3 attaches repositories only for a caller that may read files.
  await assert.rejects(read(held), refused('unavailable'));
  assert.deepEqual(asked, []);

  let reads = 0;
  const moved = Effect.suspend(() => registered(reads++ ? [{ id: repository, name: 'nested', root: '/project/moved' }] : nested));
  await assert.rejects(read(held, moved), refused('stale'));
});
