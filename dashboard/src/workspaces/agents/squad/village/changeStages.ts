import type { BoatReport, FileChange, FileObservation, PullRequest, RecordedEdits } from '../model.ts';

/** `yes` and `no` each rest on evidence for the exact content shown. Everything else is `unknown`. */
export type Standing = 'yes' | 'no' | 'unknown';
export interface Stage {
  readonly key: 'attempted' | 'rejected' | 'applied' | 'verified' | 'accepted';
  readonly title: string;
  readonly standing: Standing;
  readonly notes: readonly string[];
}
export interface Attempt { readonly who: string; readonly file: FileObservation }
export interface CheckedPull { readonly item: PullRequest; readonly report: BoatReport | undefined }
export interface StageEvidence {
  readonly change: FileChange;
  /** Recorded edits of this path in this checkout, oldest first. */
  readonly attempts: readonly Attempt[];
  /** Agents with an edit of this file open now. */
  readonly running: readonly string[];
  readonly edits?: RecordedEdits | null | undefined;
  readonly pulls: readonly CheckedPull[];
  /** Completed test commands recorded in this checkout. */
  readonly testRuns: number;
  /** The file changed after these lines were read. */
  readonly outdated: boolean;
}

export const shortId = (id: string) => id.slice(0, 10);
const plural = (count: number, one: string) => count + ' ' + one + (count === 1 ? '' : 's');
const names = (rows: readonly string[]) => [...new Set(rows)].join(', ');
const unfinished = new Set(['failed', 'cancelled', 'interrupted']);
const waiting = new Set(['running', 'pending', 'waiting']);

/** A check counts for a commit that holds the shown bytes at this path as part of the revision it ran on. */
export function checkedCommits({ comparison, commit, committed, head }: FileChange) {
  const commits = new Set<string>();
  if (comparison === 'commit' && commit) commits.add(commit.oid);
  if (comparison === 'commit' && committed && head) commits.add(head);
  return commits;
}

function checkResult(report: Extract<BoatReport, { state: 'observed' }>): Standing {
  const count = (...statuses: string[]) =>
    report.counts.reduce((sum, row) => sum + (statuses.includes(row.status) ? row.count : 0), 0);
  if (count('failure', 'cancelled', 'action-required')) return 'no';
  if (count('pending') || report.checksHidden || !count('success')) return 'unknown';
  return 'yes';
}

function verified({ change, pulls, testRuns }: StageEvidence): Omit<Stage, 'key' | 'title'> {
  const commits = checkedCommits(change);
  const notes: string[] = [];
  const results: Standing[] = [];
  for (const { item, report } of pulls) {
    if (!report || report.state !== 'observed') {
      notes.push(`${item.key}: checks could not be read.`);
      continue;
    }
    const { checksCommit } = report;
    if (!checksCommit) {
      notes.push(`${item.key}: the host did not name the commit its checks ran on.`);
      continue;
    }
    const result = checkResult(report);
    const outcome = result === 'yes' ? 'passed' : result === 'no' ? 'did not pass' : 'have not finished';
    if (commits.has(checksCommit)) {
      results.push(result);
      notes.push(`${item.key}: checks ${outcome} on ${shortId(checksCommit)}, which holds these lines.`);
    } else notes.push(`${item.key}: checks ${outcome} on ${shortId(checksCommit)}, another revision. They do not count here.`);
  }
  if (testRuns) notes.push(`${plural(testRuns, 'test run')} recorded in this checkout. T3 does not record the content a run used, so none count.`);
  if (change.comparison === 'working') notes.unshift('Checks run on commits. These lines are not committed.');
  if (!notes.length) notes.push('No check of this content can be read from here.');
  return { standing: results.includes('no') ? 'no' : results.includes('unknown') || !results.length ? 'unknown' : 'yes', notes };
}

export function changeStages(evidence: StageEvidence): readonly Stage[] {
  const { change, attempts, running, edits, pulls, outdated } = evidence;
  const { after, before, commit, base, checkpoint } = change;
  const atHead = change.comparison === 'commit' && change.committed;
  const heads = checkedCommits(change);
  const proposals = pulls.flatMap(({ item, report }) => report?.state === 'observed' && report.headSha &&
    heads.has(report.headSha) ? [{ item, state: report.pullRequestState }] : []);

  const edited = attempts.filter(({ file }) => file.kind === 'file_change');
  const refused = edited.filter(({ file }) => file.refused);
  const stopped = edited.filter(({ file }) => !file.refused && unfinished.has(file.status));
  const open = names([...running, ...edited.filter(({ file }) => waiting.has(file.status)).map(row => row.who)]);
  const attempted: string[] = [];
  if (edited.length) attempted.push(`${plural(edited.length, 'recorded edit')} of this file by ${names(edited.map(row => row.who))}.`);
  if (open) attempted.push(`Being edited now by ${open}.`);
  for (const { item, state } of proposals) if (state === 'open') attempted.push(`Proposed in ${item.key} at this commit.`);

  const rejected = [
    ...(refused.length ? [`${plural(refused.length, 'edit')} declined before running, by ${names(refused.map(row => row.who))}.`] : []),
    ...(stopped.length ? [`${plural(stopped.length, 'edit')} did not finish: ${names(stopped.map(({ file }) => file.status))}.`] : []),
    ...proposals.flatMap(({ item, state }) => state === 'closed' ? [`${item.key} was closed without merging at this commit.`] : []),
  ];

  const applied: string[] = [];
  let inTree: Standing = 'yes';
  if (outdated) {
    inTree = 'unknown';
    applied.push('The file changed after these lines were read.');
  } else if (change.conflict) {
    inTree = 'no';
    applied.push('Git reports an unresolved conflict in this file.');
  } else if (change.comparison === 'commit' && change.dirty) {
    inTree = 'no';
    applied.push('The working file has different content now.');
  } else if (change.comparison === 'commit' && !change.committed) {
    inTree = 'no';
    applied.push('The checked out commit holds other content.');
  } else {
    applied.push(!after ? 'The working tree no longer has this file.'
      : after.blob ? `The working file is blob ${shortId(after.blob)}.` : 'The working file was read, but not its lines.');
    if (checkpoint && after) applied.push(`T3 checkpoint ${shortId(checkpoint.commit)} saved the same bytes.`);
    if (edits?.digest && edits.digest === after?.digest) {
      const known = edited.filter(({ file }) => edits.edits.has(file.id));
      const standing = known.filter(({ file }) => edits.edits.get(file.id) === 'matched');
      if (known.length) applied.push(`${standing.length} of ${plural(known.length, 'recorded edit')} in this thread still stand line for line.`);
    }
  }

  const accepted: string[] = [];
  let kept: Standing = 'no';
  if (change.comparison === 'commit' && commit) {
    kept = 'yes';
    accepted.push(`Committed in ${shortId(commit.oid)}.`);
  } else accepted.push(before ? 'Not committed. HEAD holds the earlier content.' : 'Not committed.');
  if (base?.holds === true) {
    kept = 'yes';
    accepted.push(after ? `${base.name} holds the same bytes.` : `${base.name} has no file here either.`);
  } else if (base?.holds === false) accepted.push(`${base.name} holds other content.`);
  for (const { item } of pulls) if (item.snapshot?.review === 'approved')
    accepted.push(`${item.key} has an approving review. T3 does not name the commit reviewed, so it does not count.`);

  return [
    { key: 'attempted', title: 'Attempted or proposed', standing: attempted.length ? 'yes' : 'unknown',
      notes: attempted.length ? attempted : ['No recorded edit names this file. It may have changed outside T3.'] },
    { key: 'rejected', title: 'Rejected or failed', standing: rejected.length ? 'yes' : 'unknown',
      notes: rejected.length ? rejected : ['No rejection is recorded. The history kept here is partial.'] },
    { key: 'applied', title: atHead ? 'In the working tree' : 'Applied to the working tree', standing: inTree, notes: applied },
    { key: 'verified', title: 'Verified by a check', ...verified(evidence) },
    { key: 'accepted', title: 'Accepted', standing: kept, notes: accepted },
  ];
}
