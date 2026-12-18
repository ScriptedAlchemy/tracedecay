import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planBackgroundSchedule } from '../src/backgroundConsumerSchedule.ts';

const state = { enabled: true, due: true, hasNewActivity: true, idleMs: 900_000, minIdleMs: 900_000 };

test('model-free history, rollup and curation work can run without a provider', () => {
  assert.deepEqual(planBackgroundSchedule('history-search', state), { action: 'run-model-free', reason: 'model-free-policy' });
  assert.deepEqual(planBackgroundSchedule('summary-rollup', state), { action: 'run-model-free', reason: 'model-free-policy' });
  assert.deepEqual(planBackgroundSchedule('curation', { ...state, hasNewActivity: false }), {
    action: 'run-model-free', reason: 'model-free-policy',
  });
});

test('model-requiring extraction and reflection are delegated to the host provider', () => {
  assert.deepEqual(planBackgroundSchedule('fact-extraction', state), {
    action: 'request-host-provider', reason: 'host-owned-generation',
  });
  assert.deepEqual(planBackgroundSchedule('reflection', state), {
    action: 'request-host-provider', reason: 'host-owned-generation',
  });
});

test('schedule gates preserve activity, idle, due and consent boundaries', () => {
  assert.deepEqual(planBackgroundSchedule('summary-rollup', { ...state, enabled: false }), { action: 'skip', reason: 'disabled' });
  assert.deepEqual(planBackgroundSchedule('curation', { ...state, due: false }), { action: 'skip', reason: 'not-due' });
  assert.deepEqual(planBackgroundSchedule('summary-rollup', { ...state, hasNewActivity: false }), {
    action: 'skip', reason: 'waiting-for-activity',
  });
  assert.deepEqual(planBackgroundSchedule('reflection', { ...state, idleMs: 1000, minIdleMs: 900_000 }), {
    action: 'skip', reason: 'waiting-for-idle',
  });
  assert.deepEqual(planBackgroundSchedule('skill-proposal', state), {
    action: 'skip', reason: 'unsupported-in-host',
  });
});
