import { expect, it } from 'vitest';
import type { BoatReport, FileChange, FileObservation, PullRequest } from '../model.ts';
import { changeStages, type StageEvidence, type Stage } from './changeStages.ts';

const commit = 'c'.repeat(40), head = 'd'.repeat(40), older = 'e'.repeat(40), digest = 'a'.repeat(64);
const side = { path: 'a.ts', blob: 'b'.repeat(40), size: 9, digest };
const saved: FileChange = {
  state: 'change', checkoutId: 'here', head, path: 'a.ts', revision: 'r', comparison: 'commit', dirty: false, conflict: false,
  before: { ...side, blob: '1'.repeat(40) }, after: side, commit: { oid: commit, parent: older, at: 1 }, committed: true,
  base: { name: 'origin/main', commit: older, remote: true, standing: 'absent' }, checkpoint: null, shape: 'text', added: 1, removed: 0, endings: false,
  rows: [], total: 0, hunks: 0, offset: 0, next: null, declarations: null, declarationsOmitted: 0, outside: null,
};
const working: FileChange = { ...saved, comparison: 'working', dirty: true, committed: false };
const item: PullRequest = { kind: 'pr', id: 'pr', scope: 'x/y', key: '#7', title: null, snapshot: null };
type Observed = Extract<BoatReport, { state: 'observed' }>;
const report = (value: Partial<Observed>): Observed => ({
  state: 'observed', headSha: null, checksCommit: null, checksBase: null, checksMatchHead: 'unknown', detailObservedAt: 1, parts: [],
  activity: null, observedAt: 1, pullRequestState: 'open', counts: [{ status: 'success', count: 3 }], checksHidden: false,
  attention: [], approvals: null, incomplete: false, ...value,
});
const file = (value: Partial<FileObservation>): FileObservation => ({
  id: 'one', kind: 'file_change', path: 'a.ts', status: 'completed', at: '2026-12-22T00:00:00Z', checkoutId: 'here', ...value });
function read(value: Partial<StageEvidence>) {
  const stages = changeStages({ change: saved, attempts: [], running: [], pulls: [], testRuns: 0, outdated: false, ...value });
  return Object.fromEntries(stages.map(stage => [stage.key, stage])) as Record<Stage['key'], Stage>;
}
const checks = (value: Partial<Observed>, change = saved) =>
  read({ change, pulls: [{ item, report: report(value) }] }).verified;

it('counts a passed check only for a commit that holds the shown content', () => {
  expect(checks({ checksCommit: commit }).standing).toBe('yes');
  expect(checks({ checksCommit: head }).standing).toBe('yes');
  const stale = checks({ checksCommit: older });
  expect(stale.standing).toBe('unknown');
  expect(stale.notes.join()).toContain('another revision');
  // The commit's own content is no longer what HEAD holds.
  expect(checks({ checksCommit: head }, { ...saved, committed: false }).standing).toBe('unknown');
  // Uncommitted lines never ran in a hosted check, whichever commit it names.
  for (const checksCommit of [commit, head, older]) expect(checks({ checksCommit }, working).standing).toBe('unknown');
});

it('keeps hidden, pending, unnamed and unread checks unknown, and a failure is a no', () => {
  expect(checks({ checksCommit: commit, checksHidden: true }).standing).toBe('unknown');
  expect(checks({ checksCommit: commit, counts: [{ status: 'success', count: 1 }, { status: 'pending', count: 1 }] }).standing).toBe('unknown');
  expect(checks({ checksCommit: commit, counts: [{ status: 'skipped', count: 2 }] }).standing).toBe('unknown');
  expect(checks({ checksCommit: commit, counts: [{ status: 'success', count: 1 }, { status: 'failure', count: 1 }] }).standing).toBe('no');
  expect(checks({ checksCommit: null }).standing).toBe('unknown');
  expect(read({ pulls: [{ item, report: undefined }] }).verified.standing).toBe('unknown');
  // A pass beside a request whose result is missing is not the whole answer. A known failure still is.
  const passed = { item, report: report({ checksCommit: commit }) };
  const failed = { item, report: report({ checksCommit: commit, counts: [{ status: 'failure', count: 1 }] }) };
  for (const missing of [{ item, report: undefined }, { item, report: { state: 'unavailable' } as const }, { item, report: report({}) },
    { item, report: undefined, reading: true as const }, { ...passed, reading: true as const }]) {
    expect(read({ pulls: [passed, missing] }).verified.standing).toBe('unknown');
    expect(read({ pulls: [missing, failed] }).verified.standing).toBe('no');
  }
  expect(read({ pulls: [{ ...failed, reading: true }] }).verified.standing).toBe('no');
  expect(read({ pulls: [passed, { item, report: report({ checksCommit: older }) }] }).verified.standing).toBe('yes');
  const runs = read({ testRuns: 2 }).verified;
  expect([runs.standing, runs.notes.join()]).toEqual(['unknown', expect.stringContaining('2 test runs')]);
});

it('separates attempted, rejected, applied and accepted', () => {
  const attempts = [
    { who: 'Lead', file: file({}) }, { who: 'Reviewer', file: file({ id: 'two', status: 'failed', refused: true }) },
    { who: 'Lead', file: file({ id: 'three', status: 'interrupted' }) },
  ];
  const stages = read({ change: working, attempts, running: ['Tester'], edits: { digest, edits: new Map([['one', 'matched']]) } });
  expect(Object.values(stages).map(stage => stage.standing)).toEqual(['yes', 'yes', 'yes', 'unknown', 'no']);
  expect(stages.attempted.notes.join()).toMatch(/3 recorded edits.*Lead, Reviewer.*Being edited now by Tester/);
  expect(stages.rejected.notes.join()).toMatch(/1 edit declined.*Reviewer.*1 edit did not finish: interrupted/);
  expect(stages.applied.notes.join()).toContain('1 of 1 recorded edit');
  // Saved lines that matched other bytes say nothing about these.
  expect(read({ change: working, attempts, edits: { digest: 'f'.repeat(64), edits: new Map([['one', 'matched']]) } })
    .applied.notes.join()).not.toContain('recorded edit');
  expect(read({}).attempted.standing).toBe('unknown');
  expect(read({}).rejected.standing).toBe('unknown');
});

it('does not carry applied or accepted to other content', () => {
  expect(read({ change: { ...working, conflict: true } }).applied.standing).toBe('no');
  expect(read({ change: { ...saved, dirty: true } }).applied.standing).toBe('no');
  expect(read({ change: working, outdated: true }).applied.standing).toBe('unknown');
  expect(read({ change: working }).accepted.standing).toBe('no');
  const approved = { ...item, snapshot: { state: 'open', draft: false, checks: 'passing', review: 'approved', syncedAt: '' } } as const;
  const review = read({ change: working, pulls: [{ item: approved, report: undefined }] }).accepted;
  expect([review.standing, review.notes.join()]).toEqual(['no', expect.stringContaining('does not name the commit reviewed')]);
});

it('accepts only what the base branch holds now', () => {
  const on = (standing: NonNullable<FileChange['base']>['standing'], value: Partial<StageEvidence> = {}, change = saved) =>
    read({ change: { ...change, base: { ...saved.base!, standing } }, ...value }).accepted;
  expect(on('landed').standing).toBe('yes');
  expect(on('landed').notes.join()).toContain('origin/main, as last fetched, holds this change');
  // A local commit is not acceptance, and neither is a change that the branch took and undid.
  expect(on('absent').standing).toBe('no');
  expect(on('absent').notes.join()).toMatch(/Committed in c+\. A commit alone is not acceptance/);
  expect(on('undone').standing).toBe('no');
  expect(on('undone').notes.join()).toContain('later undid it');
  expect(on('already').standing).toBe('no');
  expect(on('replaced').standing).toBe('unknown');
  expect(on('changed').standing).toBe('unknown');
  expect(on('changed').notes.join()).toContain('changed or moved this file');
  expect(on(null).standing).toBe('unknown');
  expect(read({ change: { ...saved, base: null } }).accepted.standing).toBe('unknown');
  expect(on('landed', { outdated: true }).standing).toBe('unknown');
  // A merge that this checkout has not fetched cannot be denied. A closed request changes nothing.
  const pull = (pullRequestState: string) => ({ pulls: [{ item, report: report({ headSha: commit, pullRequestState }), touches: true }] });
  expect(on('absent', pull('merged')).standing).toBe('unknown');
  expect(on('undone', pull('merged')).standing).toBe('no');
  expect(on('absent', pull('closed')).standing).toBe('no');
});

it('lets a pull request speak only for the files it changed', () => {
  const pull = (pullRequestState: string, touches?: boolean | null, headSha = commit) =>
    read({ pulls: [{ item, report: report({ headSha, pullRequestState }), touches }] });
  expect(pull('closed', true).rejected.standing).toBe('yes');
  expect(pull('closed', true, older).rejected.standing).toBe('unknown');
  expect(pull('open', true).attempted.standing).toBe('yes');
  expect(pull('closed', false).rejected).toMatchObject({ standing: 'unknown', notes: [expect.not.stringContaining('#7')] });
  expect(pull('open', false).attempted.standing).toBe('unknown');
  for (const unread of [null, undefined]) {
    expect(pull('closed', unread).rejected.standing).toBe('unknown');
    expect(pull('closed', unread).rejected.notes.join()).toContain('Whether it changed this file cannot be read');
  }
});

it('says that a filtered file may or may not differ from HEAD', () => {
  const change: FileChange = { ...working, dirty: null, after: { ...side, blob: null }, base: { ...saved.base!, standing: null } };
  const stages = read({ change });
  expect(stages.accepted.standing).toBe('unknown');
  expect(stages.accepted.notes.join()).not.toContain('Not committed');
  expect(read({ change: { ...saved, dirty: null } }).applied.standing).toBe('unknown');
});
