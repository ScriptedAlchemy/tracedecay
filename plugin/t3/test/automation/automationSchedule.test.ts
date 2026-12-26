import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { AutomationSettings, FileJob, RunRecord } from '../../src/automation/contracts.ts';
import { decideJob, type JobDecision } from '../../src/automation/schedule.ts';

const settings: AutomationSettings = { enabled: true, backend: 'codex', paidGeneration: 'allowed' };
const job: FileJob = { id: 'nightly', enabled: true, schedule: { kind: 'interval', everyMs: 3_600_000 }, cooldownMs: 600_000, output: 'out.md', paid: true };
const record = (patch: Partial<RunRecord> = {}): RunRecord => ({
  runId: 'r', taskKey: 'user_job:nightly', trigger: 'scheduler', status: 'succeeded', backend: 'codex',
  startedAtMs: 0, completedAtMs: 1_000_000, billing: 'charged', failure: null, receipt: null, acknowledgedAtMs: null, ...patch,
});
const reason = (decision: JobDecision) => decision.action === 'run' ? 'run' : decision.reason;

test('opt-in, backend and billing fences refuse before any cadence check', () => {
  assert.equal(reason(decideJob({ ...settings, enabled: false }, job, [], 0)), 'automation-disabled');
  assert.equal(reason(decideJob({ ...settings, backend: null }, job, [], 0)), 'backend-unconfigured');
  assert.equal(reason(decideJob(settings, { ...job, enabled: false }, [], 0)), 'job-disabled');
  assert.equal(reason(decideJob(settings, { ...job, schedule: { kind: 'manual' } }, [], 0)), 'manual');
  assert.equal(reason(decideJob({ ...settings, paidGeneration: 'refused' }, job, [], 0)), 'paid-refused');
  assert.equal(reason(decideJob({ ...settings, paidGeneration: 'refused' }, { ...job, paid: false }, [], 0)), 'run');
});

test('interval, cooldown and clock skew are measured from the last scheduled completion', () => {
  const done = record();
  assert.equal(reason(decideJob(settings, job, [done], 1_000_000 + 3_599_999)), 'interval');
  assert.equal(reason(decideJob(settings, job, [done], 1_000_000 + 3_600_000)), 'run');
  assert.equal(reason(decideJob(settings, job, [done], 999_999)), 'clock-skew');
  // An explicit run does not reset the opted-in cadence.
  assert.equal(reason(decideJob(settings, job, [record({ trigger: 'explicit', completedAtMs: 4_000_000 }), done], 4_600_000)), 'run');
  const failed = record({ status: 'failed', failure: { code: 'provider', retryable: true } });
  assert.equal(reason(decideJob(settings, job, [failed], 1_599_999)), 'cooldown');
  assert.equal(reason(decideJob(settings, job, [failed], 1_600_000)), 'run');
  assert.equal(reason(decideJob(settings, job, [record({ status: 'failed', failure: { code: 'denied', retryable: false } })], 9e9)), 'non-retryable-failure');
  const manual = record({ trigger: 'explicit', completedAtMs: 2_000_000 });
  const terminal = record({ status: 'failed', failure: { code: 'write-failed', retryable: false } });
  assert.equal(reason(decideJob(settings, job, [manual, terminal], 5_599_999)), 'interval');
  assert.equal(reason(decideJob(settings, job, [manual, terminal], 5_600_000)), 'run');
  // A failure under a replaced backend does not impose its cooldown.
  assert.equal(reason(decideJob(settings, job, [record({ ...failed, backend: 'other' }), done], 1_100_000)), 'interval');
  // Skipped reservations never count as cadence.
  assert.equal(reason(decideJob(settings, job, [record({ status: 'skipped', completedAtMs: 9e9 })], 1)), 'run');
});

test('the first successful recovery starts a fresh interval even after an earlier scheduled success', () => {
  const minute: FileJob = { ...job, schedule: { kind: 'interval', everyMs: 60_000 } };
  const previous = record({ completedAtMs: 1_000 });
  const recovered = record({ trigger: 'explicit', completedAtMs: 63_000 });
  const manual = record({ trigger: 'explicit', completedAtMs: 90_000 });
  for (const trigger of ['explicit', 'scheduler'] as const) {
    const failed = record({ trigger, completedAtMs: 62_000, status: 'failed', failure: { code: 'write-failed', retryable: false } });
    const history = [recovered, failed, previous];
    assert.equal(reason(decideJob(settings, minute, history, 63_001)), 'interval');
    assert.equal(reason(decideJob(settings, minute, [manual, ...history], 122_999)), 'interval');
    assert.equal(reason(decideJob(settings, minute, [manual, ...history], 123_000)), 'run');
  }
});

test('in-flight and unacknowledged indeterminate runs block automatic retries', () => {
  assert.equal(reason(decideJob(settings, job, [record({ status: 'reserved', completedAtMs: null })], 9e9)), 'in-flight');
  const unknown = record({ status: 'indeterminate', billing: 'uncertain', trigger: 'explicit', failure: { code: 'interrupted', retryable: false } });
  assert.equal(reason(decideJob(settings, job, [unknown], 9e9)), 'indeterminate-unacknowledged');
  assert.equal(reason(decideJob(settings, job, [{ ...unknown, acknowledgedAtMs: 5 }], 9e9)), 'run');
});
