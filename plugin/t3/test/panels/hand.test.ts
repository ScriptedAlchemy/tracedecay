import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { ScreenViewHand, ScreenViewThreadTools } from '@t3tools/plugin-api/ui';
import { handOf, nextHand, type Hand, type RosterRead } from '../../src/hand.ts';

const thread = { threadId: 'thread', projectId: 'home' };
// Only the scope is read here. The rest of the tools passes through untouched.
const tools = { scope: { environmentId: 'env', ...thread } } as ScreenViewThreadTools;
const none: ScreenViewHand = { at: 'none' }, here: ScreenViewHand = { at: 'here', thread, tools };
const away: ScreenViewHand = { at: 'elsewhere', thread, back: async () => ({ status: 'completed' }) }, back: ScreenViewHand = { at: 'returning', thread };

test('the hand follows the place, and its tools wait for the first roster after a visit', () => {
  const steps: [ScreenViewHand, RosterRead, Hand['at']][] = [
    [here, 'unread', 'here'], // A thread that never left shows its tools as soon as the roster is read, as before.
    [here, 'refused', 'here'],
    [away, 'unread', 'elsewhere'],
    [away, 'read', 'elsewhere'],
    [back, 'read', 'elsewhere'], // T3 is on the way back. The world still stands in the other project.
    [here, 'unread', 'returning'],
    [here, 'refused', 'returning'],
    [here, 'read', 'here'],
    [none, 'read', 'none'],
    [here, 'unread', 'here'],
    [away, 'refused', 'elsewhere'],
    [here, 'read', 'here'],
  ];
  let at: Hand['at'] = 'none';
  for (const [held, roster, expected] of steps) {
    at = nextHand(at, held.at, roster);
    assert.equal(at, expected, `${held.at} with its roster ${roster}`);
  }
});

test('only a thread at hand carries tools', () => {
  assert.deepEqual(handOf('none', none, 'read'), { at: 'none' });
  assert.deepEqual(handOf('here', away, 'read'), { at: 'elsewhere', thread });
  assert.deepEqual(handOf('elsewhere', here, 'unread'), { at: 'returning', thread });
  assert.deepEqual(handOf('returning', here, 'read'), { at: 'here', thread, tools });
});
