import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readAdopted, verifyAdoptedSummary, viewNotice, verificationNotice, positionLabel } from '../src/AdoptedRead.ts';
import {
  adoption, closed, decisionsPage, digest, forgotten, ok, refused, retracted, saved, scriptedReaders, summariesPage,
  summary, verified,
} from './adoptedConsumerFixture.mjs';

const signal = () => new AbortController().signal;

test('assembles every page of one reviewed snapshot and continues with its digest', async () => {
  const { readers, calls } = scriptedReaders({
    decisions: [decisionsPage([saved('f1', 'Use Bazel'), forgotten('f2')], 2), decisionsPage([saved('f3', 'Keep T3 generic')])],
    summaries: [summariesPage([summary('s1')])],
  });
  const view = await readAdopted(readers, signal());
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.facts.map(fact => [fact.id, fact.status]), [['f1', 'saved'], ['f2', 'forgotten'], ['f3', 'saved']]);
  assert.deepEqual(view.summaries.map(item => item.id), ['s1']);
  assert.equal(view.truncated, false);
  assert.deepEqual(view.adoption, adoption());
  assert.deepEqual(calls.decisions, [{}, { offset: 2, digest: digest('a') }]);
  assert.deepEqual(calls.summaries, [{}]);
  assert.equal(viewNotice(view), '');
});

test('unavailable and retracted close the view without any adopted record', async () => {
  for (const [reply, state] of [[closed('unavailable'), 'unavailable'], [retracted(), 'retracted']]) {
    const { readers, calls } = scriptedReaders({ decisions: [reply], summaries: [] });
    const view = await readAdopted(readers, signal());
    assert.equal(view.state, state);
    assert.equal('facts' in view || 'summaries' in view || 'adoption' in view, false);
    assert.equal(calls.summaries.length, 0);
  }
  const { readers } = scriptedReaders({ decisions: [retracted()], summaries: [] });
  const view = await readAdopted(readers, signal());
  assert.deepEqual(view, { state: 'retracted', revision: 4, digest: digest('e'), collectionRevision: 3 });
  assert.match(viewNotice(view), /retracted at revision 4\. Its decisions and summaries are no longer shown/);
  assert.match(viewNotice({ state: 'unavailable' }), /No reviewed adoption is available here/);
});

test('summaries that become unavailable or retracted after decisions were read hide the decisions too', async () => {
  for (const reply of [closed('unavailable'), retracted()]) {
    const { readers } = scriptedReaders({ decisions: [decisionsPage([saved('f1', 'x')])], summaries: [reply] });
    const view = await readAdopted(readers, signal());
    assert.equal('facts' in view, false);
  }
});

test('a snapshot that changes mid-read restarts from the first page and gives up after bounded attempts', async () => {
  const restarted = scriptedReaders({
    decisions: [decisionsPage([saved('f1', 'old')], 1), closed('stale'), decisionsPage([saved('f1', 'new')], null, { digest: digest('f') })],
    summaries: [summariesPage([], null, { digest: digest('f') })],
  });
  const view = await readAdopted(restarted.readers, signal());
  assert.equal(view.state, 'ready');
  assert.deepEqual(view.facts.map(fact => fact.content), ['new']);
  assert.deepEqual(restarted.calls.decisions, [{}, { offset: 1, digest: digest('a') }, {}]);

  // A continuation page that names a different snapshot is never merged.
  const swapped = scriptedReaders({
    decisions: [decisionsPage([saved('f1', 'a')], 1), decisionsPage([saved('f2', 'b')], null, { revision: 9 }),
      decisionsPage([saved('f1', 'a')])],
    summaries: [summariesPage([])],
  });
  assert.deepEqual((await readAdopted(swapped.readers, signal())).facts.map(fact => fact.id), ['f1']);

  // Decisions and summaries from different snapshots are re-read together.
  const split = scriptedReaders({
    decisions: [decisionsPage([]), decisionsPage([])],
    summaries: [summariesPage([], null, { collectionRevision: 7 }), summariesPage([])],
  });
  assert.equal((await readAdopted(split.readers, signal())).state, 'ready');
  assert.equal(split.calls.decisions.length, 2);

  const churn = scriptedReaders({ decisions: [closed('stale'), closed('stale')], summaries: [] });
  const changed = await readAdopted(churn.readers, signal(), { maxAttempts: 2 });
  assert.deepEqual(changed, { state: 'changed' });
  assert.match(viewNotice(changed), /kept changing/);
});

test('host refusals read as unavailable; storage and contract faults show nothing', async () => {
  const cases = [
    [{ ok: false, code: 'forbidden', retryable: false }, { state: 'unavailable' }],
    [{ ok: false, code: 'invalid-scope', retryable: false }, { state: 'unavailable' }],
    [{ ok: false, code: 'unavailable', retryable: true }, { state: 'failed', retryable: true }],
    [{ ok: false, code: 'plugin-error', retryable: true, pluginError: { reason: 'invalid-record' } }, { state: 'failed', retryable: false }],
    [{ ok: false, code: 'cancelled', retryable: false }, { state: 'cancelled' }],
    // A ready page whose `next` does not advance by its own length is a broken contract, not more data.
    [decisionsPage([saved('f1', 'x')], 5), { state: 'failed', retryable: false }],
    [ok({ state: 'ready', adoption: adoption(), facts: [], next: 0 }), { state: 'failed', retryable: false }],
  ];
  for (const [reply, expected] of cases) {
    const { readers } = scriptedReaders({ decisions: [reply], summaries: [] });
    assert.deepEqual(await readAdopted(readers, signal()), expected, JSON.stringify(reply));
  }
  assert.match(viewNotice({ state: 'failed', retryable: false }), /could not be read, so nothing from it is shown/);
});

test('conflicting identities hide the whole snapshot, including an earlier saved fact', async () => {
  for (const pages of [
    { decisions: [decisionsPage([saved('f1', 'obsolete')], 1), decisionsPage([forgotten('f1')])],
      summaries: [summariesPage([])] },
    { decisions: [decisionsPage([saved('f1', 'unrelated')])],
      summaries: [summariesPage([summary('s1'), summary('s1', { position: 'other' })])] },
  ]) {
    const { readers } = scriptedReaders(pages);
    assert.deepEqual(await readAdopted(readers, signal()), { state: 'failed', retryable: false });
  }
});

test('a fact and a summary can share an ID without shadowing each other', async () => {
  const { readers } = scriptedReaders({
    decisions: [decisionsPage([saved('shared', 'Use Bazel')])],
    summaries: [summariesPage([summary('shared')])],
  });
  const view = await readAdopted(readers, signal());
  assert.equal(view.state, 'ready');
  assert.equal(view.facts[0].content, 'Use Bazel');
  assert.equal(view.summaries[0].id, 'shared');
});

test('page budget marks the view truncated instead of reading without bound', async () => {
  const { readers, calls } = scriptedReaders({
    decisions: [decisionsPage([saved('f1', 'x')], 1), decisionsPage([saved('f2', 'y')], 2)],
    summaries: [summariesPage([summary('s1')])],
  });
  const view = await readAdopted(readers, signal(), { maxPages: 2 });
  assert.equal(view.truncated, true);
  assert.equal(calls.decisions.length, 2);
  assert.match(viewNotice(view), /Only the first pages/);
});

test('aborting a read reports cancellation and issues no further page reads', async () => {
  const controller = new AbortController();
  const { readers, calls } = scriptedReaders({
    decisions: [async () => { controller.abort(); return decisionsPage([saved('f1', 'x')], 1); }],
    summaries: [],
  });
  assert.deepEqual(await readAdopted(readers, controller.signal), { state: 'cancelled' });
  assert.deepEqual(await readAdopted(readers, controller.signal), { state: 'cancelled' });
  assert.deepEqual(await verifyAdoptedSummary(readers.summaries, 's1', adoption(), controller.signal),
    { state: 'cancelled' });
  assert.equal(calls.decisions.length, 1);
  assert.equal(calls.summaries.length, 0);
  assert.equal(viewNotice({ state: 'cancelled' }), '');
});

test('verifying a summary is bound to the listed snapshot and reports refusal without hiding the record', async () => {
  const shown = adoption();
  const check = async reply => {
    const { readers, calls } = scriptedReaders({ decisions: [], summaries: [reply] });
    const result = await verifyAdoptedSummary(readers.summaries, 's1', shown, signal());
    assert.deepEqual(calls.summaries, [{ summaryId: 's1' }]);
    return result;
  };
  const good = await check(verified('s1'));
  assert.equal(good.state, 'verified');
  assert.match(verificationNotice(good), /Verified against this thread’s evidence \(1 source\)/);
  assert.deepEqual(await check(verified('s1', { digest: digest('9') })), { state: 'stale' });
  assert.deepEqual(await check(verified('s1', { revision: 4 })), { state: 'stale' });
  assert.deepEqual(await check(verified('other')), { state: 'stale' });
  const redacted = await check(refused('evidence-unavailable'));
  assert.match(verificationNotice(redacted), /changed or was redacted[^]*stays listed/);
  assert.match(verificationNotice(await check(refused('not-found'))), /not part of this thread’s adoption/);
  assert.deepEqual(await check(retracted()), { state: 'retracted', revision: 4, digest: digest('e'), collectionRevision: 3 });
  assert.deepEqual(await check(closed('unavailable')), { state: 'unavailable' });
  for (const code of ['forbidden', 'invalid-scope', 'incompatible', 'unavailable'])
    assert.deepEqual(await check({ ok: false, code, retryable: false }), { state: 'unavailable' });
  assert.deepEqual(await check(summariesPage([])), { state: 'failed', retryable: false });
});

test('fork positions show their timestamp and reference', () => {
  assert.equal(positionLabel('plain-id'), 'plain-id');
  assert.equal(positionLabel('2026-12-01T00:00:00.000Z\x01message:m1\x01000000000012\x0100'),
    '2026-12-01T00:00:00.000Z · message:m1');
});
