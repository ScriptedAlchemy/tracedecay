import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { FeatureEvidence, FeatureEvidenceError, FeatureLinkedPullRequest } from '@t3tools/plugin-api/feature-evidence';
import { FeatureProjectStorage } from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import { EnvironmentId, ProjectId, ThreadId, type PluginOperationJson } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { boatChecks } from '../../src/impact.ts';
import { impact, inspectBoat } from '../../src/impactHost.ts';


const linkKey = { host: 'github.com', repository: 'example/repo', number: 7 };
// A test double supplies only the members the operation under test reads.
const double = <Service>(members: Partial<Service>) => members as Service;
type Invocation = typeof FeatureInvocation.Service;
type Evidence = typeof FeatureEvidence.Service;
type Workspace = Effect.Success<Evidence['readWorkspace']>;
type Json = typeof PluginOperationJson.Type;
type Part = typeof FeatureLinkedPullRequest.Type;
type Entry = Part | Effect.Effect<never, FeatureEvidenceError>;
type Parts = Record<Part['part'], Entry>;
// The observed form, with `state` left open so that a test can compare the other states.
type Linked = Omit<Extract<typeof boatChecks.output.Type, { state: 'observed' }>, 'state'> & { state: string };
const scope = { environmentId: EnvironmentId.make('env'), projectId: ProjectId.make('project'), threadId: ThreadId.make('thread') };
const workspace = double<Workspace>({ scope, cwd: '/project', workspaceRoot: '/project', worktreePath: null, revision: 'core:2:7',
  linkedPullRequestRevision: 'core:7' });
const head = 'a'.repeat(40);
const otherHead = 'f'.repeat(40);
const digest = 'c'.repeat(64);
const analysis = {
  state: 'ready', path: 'src/lib.rs', worktree: 'd'.repeat(64), digest, sourceDigest: digest,
  generation: '1', head, reused: false, selection: 'symbol',
  symbols: [{ path: 'src/lib.rs', name: 'target', line: 1 }], callers: [],
  tests: [{ path: 'src/lib.rs', name: 'reaching', line: 9 }],
  coverage: {
    state: 'partial', scope: 'supplied_files', relationSemantics: 'static_candidates',
    filesListed: 1, filesIndexed: 1, filesPartial: 0, filesUnsupported: 0,
    edgeAbstentions: 0, testProviderState: 'ready', testAttributionLimited: false,
    resultLimitReached: false,
  },
  omitted: 0,
};
const timestamp = '2026-12-01T00:00:00.000Z';
const detailValue = (overrides: object = {}) => ({
  provider: 'github',
  capabilities: {
    diff: true, comment: false, actions: [], mergeMethods: [], search: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: { actions: [], comment: false, resolve: false, verdicts: [], requestReviewers: false },
  projectId: 'project', projectTitle: 'Project', workspaceRoot: '/project',
  repository: 'example/repo', number: 7, title: 'Linked PR', body: 'Provider description',
  url: 'https://github.com/example/repo/pull/7', author: null, state: 'open', isDraft: false,
  mergeability: 'unknown', additions: 1, deletions: 0, changedFiles: 1,
  headBranch: 'feature', headSha: head, baseBranch: 'main',
  createdAt: timestamp, updatedAt: timestamp, observedAt: 123,
  mergedAt: null, closedAt: null, reviewers: [], labels: [], checks: [],
  mergeCapabilities: { merge: false, squash: false, rebase: false },
  ...overrides,
});
const activityValue = (overrides: object = {}) => ({
  comments: [], commentCount: 201, commentsTruncated: true,
  reviewThreadsTruncated: true, reviewThreads: [],
  commits: [
    { oid: head, messageHeadline: 'Change', committedDate: timestamp },
    { oid: 'b'.repeat(40), messageHeadline: 'Earlier', committedDate: timestamp },
  ],
  ...overrides,
});
const checksValue = (overrides: object = {}) => ({
  state: 'open', observedAt: 124, workflowApprovalsRequired: 1,
  checks: [
    { name: 'verify', status: 'failure', description: null, url: null },
    { name: 'later', status: 'pending', description: null, url: null, placeholder: true },
  ],
  ...overrides,
});
const decodePart = Schema.decodeUnknownSync(FeatureLinkedPullRequest);
const unknown = { _tag: 'unknown' };
const reported = (sha: string) => ({ _tag: 'reported', sha });
type Value = { observedAt?: number; headSha?: string | undefined; [field: string]: unknown } | null;
const part = (name: Part['part'], value: Value, extra: object = {}) => decodePart({
  revision: workspace.linkedPullRequestRevision, linkKey, part: name, value,
  observedAt: new Date(value?.observedAt ?? 122).toISOString(),
  ...(name === 'detail' && { head: value?.headSha ? reported(value.headSha) : unknown, base: unknown }),
  ...(name === 'checks' && { head: unknown, base: unknown, currentHead: unknown, headCurrency: 'unknown' }),
  ...extra,
});
const fullParts = (): Parts => ({
  detail: part('detail', detailValue()),
  activity: part('activity', activityValue()),
  checks: part('checks', checksValue()),
});
const fail = (reason: FeatureEvidenceError['reason']) => Effect.fail(new FeatureEvidenceError({ reason }));

function runImpact(
  readLinkedPullRequest: Evidence['readLinkedPullRequest'], requested = linkKey,
  readWorkspace: Evidence['readWorkspace'] = Effect.succeed(workspace),
) {
  // One double serves as both the invocation and the storage caller.
  const invocation = {
    scope: { ...scope, type: 'thread' as const }, principal: { sessionId: 'test' },
    queryProjectWorker: () => Effect.succeed(analysis as Json),
  };
  return Effect.runPromise(impact.handle({ path: 'src/lib.rs', linkedPullRequest: requested }).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>(invocation)),
    Effect.provideService(FeatureEvidence, double<Evidence>({
      readWorkspace, readLinkedPullRequest,
    })),
    Effect.provideService(FeatureProjectStorage, double<typeof FeatureProjectStorage.Service>({
      list: () => Effect.succeed({ records: [], revision: 0, complete: true }),
    })),
    Effect.provideService(FeatureServiceInvocation, double<typeof FeatureServiceInvocation.Service>(invocation)),
  // The handler's optional host services are not under test.
  ) as Effect.Effect<{ analysis: { tests: { name: string }[] }; linkedChecks: Linked }, unknown>);
}
function runBoat(evidence: Partial<Evidence>) {
  return Effect.runPromise(inspectBoat.handle(linkKey).pipe(
    Effect.provideService(FeatureInvocation, double<Invocation>({ scope })),
    Effect.provideService(FeatureEvidence, double<Evidence>(evidence)),
  ) as Effect.Effect<Linked, unknown>);
}
const serve = (parts: Partial<Parts>, seen?: string[]): Evidence['readLinkedPullRequest'] => ({ part: name }) => {
  seen?.push(name);
  const entry = parts[name];
  assert.ok(entry !== undefined, `unexpected part ${name}`);
  return Effect.isEffect(entry) ? entry : Effect.succeed(entry);
};

test('impact preserves the independent observation time of cached activity', async () => {
  const parts = fullParts();
  parts.activity = part('activity', activityValue(), { observedAt: new Date(121).toISOString() });
  const { linkedChecks } = await runImpact(serve(parts, []));
  assert.equal(linkedChecks.parts.find(row => row.part === 'activity')?.observedAt, 121);
  assert.equal(linkedChecks.detailObservedAt, 123);
  assert.equal(linkedChecks.observedAt, 124);
});

test('impact joins detail, activity and checks from one link and revision without attributing checks to a commit', async () => {
  const seen: string[] = [];
  const value = await runImpact(serve(fullParts(), seen));
  assert.deepEqual(seen, ['detail', 'activity', 'checks']);
  assert.deepEqual(value.analysis.tests.map(item => item.name), ['reaching']);
  const linked = value.linkedChecks;
  assert.deepEqual(Schema.decodeUnknownSync(boatChecks.output)(linked), linked);
  assert.equal(linked.state, 'observed');
  assert.deepEqual(linked.linkKey, linkKey);
  assert.equal(linked.revision, workspace.linkedPullRequestRevision);
  assert.equal(linked.headSha, head);
  assert.equal(linked.headRef, 'feature');
  assert.equal(linked.baseRef, 'main');
  assert.equal(linked.comparedToLocalCommit, 'same');
  assert.equal(linked.checksTargetCommit, 'unknown');
  assert.equal(linked.detailObservedAt, 123);
  assert.equal(linked.observedAt, 124);
  assert.deepEqual(linked.parts, [
    { part: 'detail', state: 'observed', observedAt: 123 },
    { part: 'activity', state: 'observed', observedAt: 122 },
    { part: 'checks', state: 'observed', observedAt: 124 },
  ]);
  assert.deepEqual(linked.activity, {
    commentCount: 201, commentsShown: 0, commentsTruncated: true,
    reviewThreadsTruncated: true, reviewThreadsShown: 0,
    commitCount: 2, commits: [head, 'b'.repeat(40)],
  });
  assert.deepEqual(linked.counts, [{ status: 'failure', count: 1 }]);
  assert.deepEqual(linked.attention, [{ name: 'verify', status: 'failure' }]);
  assert.equal(linked.approvals, 1);
  assert.equal(linked.incomplete, true);
});

test('an unconfirmed check value never supplies a reported revision', async () => {
  const parts = fullParts();
  parts.detail = part('detail', detailValue({ headSha: undefined }));
  parts.checks = part('checks', checksValue({ headSha: head, baseSha: otherHead }));
  assert.ok('head' in parts.checks);
  assert.equal(parts.checks.head._tag, 'unknown');
  const value = await runImpact(serve(parts));
  assert.equal(value.linkedChecks.headSha, null);
  assert.equal(value.linkedChecks.comparedToLocalCommit, 'unknown');
  assert.equal(value.linkedChecks.checksTargetCommit, 'unknown');
  assert.equal(value.linkedChecks.headRef, 'feature');
});

test('a different detail head compares different while checks stay unattributed', async () => {
  const parts = fullParts();
  parts.detail = part('detail', detailValue({ headSha: otherHead }));
  const value = await runImpact(serve(parts));
  assert.equal(value.linkedChecks.headSha, otherHead);
  assert.equal(value.linkedChecks.comparedToLocalCommit, 'different');
  assert.equal(value.linkedChecks.checksTargetCommit, 'unknown');
});

test('null checks stay visible beside observed detail and activity, and native analysis survives', async () => {
  const parts = fullParts();
  parts.checks = part('checks', null);
  const value = await runImpact(serve(parts));
  assert.deepEqual(value.analysis.tests.map(item => item.name), ['reaching']);
  const linked = value.linkedChecks;
  assert.equal(linked.state, 'observed');
  assert.equal(linked.pullRequestState, 'open');
  assert.deepEqual(linked.counts, []);
  assert.deepEqual(linked.parts.find(entry => entry.part === 'checks'),
    { part: 'checks', state: 'unavailable', observedAt: null });
  assert.equal(linked.observedAt, null);
  assert.equal(linked.incomplete, true);
});

test('activity survives missing detail and checks without supplying a PR head or check target', async () => {
  const activity = part('activity', activityValue());
  const { analysis, linkedChecks } = await runImpact(serve({
    detail: fail('unavailable'), activity, checks: part('checks', null),
  }));
  assert.deepEqual(analysis.tests.map(item => item.name), ['reaching']);
  assert.equal(linkedChecks.state, 'observed');
  assert.deepEqual(Schema.decodeUnknownSync(boatChecks.output)(linkedChecks), linkedChecks);
  assert.equal(linkedChecks.pullRequestState, null);
  assert.equal(linkedChecks.headSha, null);
  assert.equal(linkedChecks.checksCommit, null);
  assert.equal(linkedChecks.checksBase, null);
  assert.deepEqual(linkedChecks.counts, []);
  assert.deepEqual(linkedChecks.parts, [
    { part: 'detail', state: 'unavailable', observedAt: null },
    { part: 'activity', state: 'observed', observedAt: 122 },
    { part: 'checks', state: 'unavailable', observedAt: null },
  ]);
  assert.equal(linkedChecks.activity?.commentsTruncated, true);
  assert.equal(linkedChecks.activity?.commits[0], head);
  assert.equal(linkedChecks.incomplete, true);
});

test('when every provider part is unavailable the observation is unavailable and native analysis survives', async () => {
  const value = await runImpact(serve({
    detail: fail('unavailable'), activity: fail('unavailable'), checks: part('checks', null),
  }));
  assert.deepEqual(value.analysis.tests.map(item => item.name), ['reaching']);
  assert.deepEqual(value.linkedChecks, { state: 'unavailable' });
});

test('an unavailable part is marked without discarding the observed parts', async () => {
  const parts = fullParts();
  parts.activity = fail('unavailable');
  const value = await runImpact(serve(parts));
  const linked = value.linkedChecks;
  assert.equal(linked.state, 'observed');
  assert.equal(linked.activity, null);
  assert.deepEqual(linked.parts.map(entry => `${entry.part}:${entry.state}`),
    ['detail:observed', 'activity:unavailable', 'checks:observed']);
  assert.equal(linked.incomplete, true);
});

test('a reply naming a different part is treated as unavailable for the part that was asked', async () => {
  const parts = fullParts();
  parts.activity = parts.checks;
  const value = await runImpact(serve(parts));
  assert.equal(value.linkedChecks.activity, null);
  assert.deepEqual(value.linkedChecks.parts.map(entry => `${entry.part}:${entry.state}`),
    ['detail:observed', 'activity:unavailable', 'checks:observed']);
});

test('absent review-thread coverage is reported as unknown, not as complete', async () => {
  const parts = fullParts();
  parts.activity = part('activity', activityValue({
    reviewThreadsTruncated: undefined, commentsTruncated: false, commentCount: 0,
  }));
  const value = await runImpact(serve(parts));
  assert.equal(value.linkedChecks.activity?.reviewThreadsTruncated, null);
  assert.equal(value.linkedChecks.activity?.commentsTruncated, false);
});

test('parts from different revisions or links are withheld as stale', async () => {
  const mismatchedRevision = fullParts();
  mismatchedRevision.activity = part('activity', activityValue(), { revision: 'core:8' });
  assert.deepEqual((await runImpact(serve(mismatchedRevision))).linkedChecks, { state: 'stale' });

  const mismatchedLink = fullParts();
  mismatchedLink.checks = part('checks', checksValue(), {
    linkKey: { ...linkKey, number: 8 },
  });
  assert.deepEqual((await runImpact(serve(mismatchedLink))).linkedChecks, { state: 'stale' });
});

test('a host-normalized link case still binds to the requested link', async () => {
  const parts = fullParts();
  const value = await runImpact(serve(parts), { ...linkKey, repository: 'Example/REPO' });
  assert.equal(value.linkedChecks.state, 'observed');
  assert.deepEqual(value.linkedChecks.linkKey, linkKey);
});

test('link and scope failures keep their distinct outcomes', async () => {
  const unlinked = await runImpact(serve({
    detail: fail('not-found'), activity: fail('not-found'), checks: fail('not-found'),
  }));
  assert.deepEqual(unlinked.linkedChecks, { state: 'unlinked' });

  const removedMidRead = fullParts();
  removedMidRead.activity = fail('not-found');
  assert.deepEqual((await runImpact(serve(removedMidRead))).linkedChecks, { state: 'stale' });

  const stale = fullParts();
  stale.checks = fail('stale');
  assert.deepEqual((await runImpact(serve(stale))).linkedChecks, { state: 'stale' });

  await assert.rejects(runImpact(serve({
    detail: fail('invalid-scope'), activity: fail('unavailable'), checks: fail('unavailable'),
  })), error => error instanceof FeatureEvidenceError && error.reason === 'invalid-scope');
});

test('boat checks expose the same observation without a local commit comparison', async () => {
  const seen: string[] = [];
  const value = await runBoat({
    readWorkspace: Effect.succeed(workspace),
    readLinkedPullRequest: serve(fullParts(), seen),
  });
  assert.deepEqual(seen, ['detail', 'activity', 'checks']);
  assert.deepEqual(Schema.decodeUnknownSync(boatChecks.output)(value), value);
  assert.equal(value.headSha, head);
  assert.equal(value.comparedToLocalCommit, 'unknown');
  assert.equal(value.checksTargetCommit, 'unknown');
  assert.deepEqual(value.attention, [{ name: 'verify', status: 'failure' }]);
});

const base = 'b'.repeat(40);
const movedBase = 'e'.repeat(40);
const attributed = (targetSha: string, baseSha = base, overrides: object = {}, currentHead: string | null = targetSha) =>
  part('checks', checksValue({ headSha: targetSha, ...overrides }), {
    head: reported(targetSha), base: reported(baseSha),
    currentHead: currentHead ? reported(currentHead) : unknown,
    headCurrency: !currentHead ? 'unknown' : currentHead === targetSha ? 'current' : 'superseded',
  });

test('a cached detail cannot turn superseded checks or unknown currency into a current result', async () => {
  for (const [current, expected] of [[otherHead, 'different'], [null, 'unknown']] as const) {
    const parts = fullParts();
    parts.checks = attributed(head, base, {checks: []}, current);
    const linked = (await runImpact(serve(parts))).linkedChecks;
    assert.equal(linked.checksCommit, head);
    assert.equal(linked.checksMatchHead, expected);
    assert.equal(linked.incomplete, true);
  }
});

test('checks are attributed to the commit and base their own reply names', async () => {
  const parts = fullParts();
  parts.checks = attributed(head);
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.deepEqual(Schema.decodeUnknownSync(boatChecks.output)(linked), linked);
  assert.equal(linked.checksCommit, head);
  assert.equal(linked.checksBase, base);
  assert.equal(linked.checksTargetCommit, 'same');
  assert.equal(linked.checksMatchHead, 'same');
  assert.equal(linked.observedAt, 124);
});

test('cached checks for an earlier head stay attributed to that commit and mark the result incomplete', async () => {
  const parts = fullParts();
  // The detail was read after a push; the checks part is an older cached read.
  parts.checks = attributed(otherHead, base, { observedAt: 90, checks: [], workflowApprovalsRequired: 0 });
  parts.activity = part('activity', activityValue({ commentCount: 0, commentsTruncated: false, reviewThreadsTruncated: false,
    commits: [{ oid: head, messageHeadline: 'Change', committedDate: timestamp }] }));
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.equal(linked.headSha, head);
  assert.equal(linked.comparedToLocalCommit, 'same');
  assert.equal(linked.checksCommit, otherHead);
  assert.equal(linked.checksMatchHead, 'different');
  assert.equal(linked.checksTargetCommit, 'different');
  assert.equal(linked.observedAt, 90);
  assert.equal(linked.detailObservedAt, 123);
  assert.equal(linked.incomplete, true);
});

test('a moved base is reported from the checks reply that observed it, beside the unchanged branch name', async () => {
  const parts = fullParts();
  parts.checks = attributed(head, movedBase);
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.equal(linked.baseRef, 'main');
  assert.equal(linked.checksBase, movedBase);
  assert.equal(linked.checksMatchHead, 'same');
});

test('a provider that names no checks commit never borrows the detail head', async () => {
  const parts = fullParts();
  parts.detail = part('detail', detailValue({ provider: 'gitlab', checksRevisions: { targetSha: head, baseSha: base } }));
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.equal(linked.headSha, head);
  assert.equal(linked.comparedToLocalCommit, 'same');
  assert.equal(linked.checksCommit, null);
  assert.equal(linked.checksBase, null);
  assert.equal(linked.checksTargetCommit, 'unknown');
  assert.equal(linked.checksMatchHead, 'unknown');
});

test('with checks unavailable the detail attribution is not promoted into check provenance', async () => {
  const parts = fullParts();
  parts.detail = part('detail', detailValue({ checksRevisions: { targetSha: head, baseSha: base } }));
  parts.checks = part('checks', null);
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.deepEqual(linked.parts.find(entry => entry.part === 'checks'),
    { part: 'checks', state: 'unavailable', observedAt: null });
  assert.equal(linked.checksCommit, null);
  assert.equal(linked.checksTargetCommit, 'unknown');
  assert.equal(linked.incomplete, true);
});

test('with detail unavailable the local commit is compared with the checks commit only', async () => {
  const parts = fullParts();
  parts.detail = fail('unavailable');
  parts.checks = attributed(otherHead);
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.equal(linked.headSha, null);
  assert.equal(linked.comparedToLocalCommit, 'unknown');
  assert.equal(linked.checksCommit, otherHead);
  assert.equal(linked.checksMatchHead, 'unknown');
  assert.equal(linked.checksTargetCommit, 'different');
});

test('a malformed checks commit is refused by the public decoder rather than attributed', () => {
  assert.throws(() => attributed('abc123'));
  assert.throws(() => attributed(head.toUpperCase()));
});

test('boat checks report the checks commit without a local comparison', async () => {
  const parts = fullParts();
  parts.checks = attributed(head);
  const value = await runBoat({ readWorkspace: Effect.succeed(workspace), readLinkedPullRequest: serve(parts) });
  assert.deepEqual(Schema.decodeUnknownSync(boatChecks.output)(value), value);
  assert.equal(value.checksCommit, head);
  assert.equal(value.checksMatchHead, 'same');
  assert.equal(value.checksTargetCommit, 'unknown');
});

test('an attributed checks part from another revision is still withheld as stale', async () => {
  const parts = fullParts();
  parts.checks = { ...attributed(head), revision: 'core:8' };
  assert.deepEqual((await runImpact(serve(parts))).linkedChecks, { state: 'stale' });
});

test('a fork pull request whose head is not the local checkout compares different on both axes', async () => {
  const parts = fullParts();
  parts.detail = part('detail', detailValue({
    headSha: otherHead, headBranch: 'contributor-feature', headRepositoryNameWithOwner: 'contributor/repo',
  }));
  parts.checks = attributed(otherHead);
  const linked = (await runImpact(serve(parts))).linkedChecks;
  assert.equal(linked.headRef, 'contributor-feature');
  assert.equal(linked.comparedToLocalCommit, 'different');
  assert.equal(linked.checksTargetCommit, 'different');
  assert.equal(linked.checksMatchHead, 'same');
  assert.equal(linked.checksCommit, otherHead);
});

for (const operation of ['boat', 'impact']) {
  test(operation + ' checks the final link snapshot independently of message traffic', async () => {
    const read = (after: Partial<Workspace>) => {
      let first = true;
      const readWorkspace = Effect.sync(() => {
        if (!first) return double<Workspace>(after);
        first = false;
        return workspace;
      });
      const readLinkedPullRequest = serve(fullParts());
      return operation === 'impact'
        ? runImpact(readLinkedPullRequest, linkKey, readWorkspace).then(value => value.linkedChecks)
        : runBoat({ readWorkspace, readLinkedPullRequest });
    };
    const message = { ...workspace, revision: 'core:2:9' };
    assert.equal((await read(message)).state, 'observed');
    await assert.rejects(read({ ...message, scope: { ...scope, threadId: ThreadId.make('elsewhere') } }), { reason: 'stale' });
    await assert.rejects(read({ ...message, linkedPullRequestRevision: 'core:8' }), { reason: 'stale' });
    for (const current of [workspace, message]) {
      const { linkedPullRequestRevision, ...missing } = current;
      await assert.rejects(read(missing), { reason: 'stale' });
    }
  });
}
