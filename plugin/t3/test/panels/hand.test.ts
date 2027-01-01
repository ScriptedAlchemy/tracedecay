import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { handOf, nextHand, type Hand, type RosterRead, type Standing, type ThreadTools } from '../../src/hand.ts';

const thread = { threadId: 'thread', projectId: 'home' };
// Only the scope is read here. The rest of the tools passes through untouched.
const tools = { scope: { environmentId: 'env', ...thread } } as ThreadTools;
const project: Standing = { at: 'project' }, home: Standing = { at: 'home', tools }, visit: Standing = { at: 'visit', thread };

test('the hand follows the place, and its tools wait for the first roster after a visit', () => {
  const steps: [Standing, RosterRead, Hand['at']][] = [
    [home, 'unread', 'here'], // A thread that never left shows its tools as soon as the roster is read, as before.
    [home, 'refused', 'here'],
    [visit, 'unread', 'elsewhere'],
    [visit, 'read', 'elsewhere'],
    [home, 'unread', 'returning'],
    [home, 'refused', 'returning'],
    [home, 'read', 'here'],
    [project, 'read', 'none'],
    [home, 'unread', 'here'],
    [visit, 'refused', 'elsewhere'],
    [home, 'read', 'here'],
  ];
  let at: Hand['at'] = 'none';
  for (const [standing, roster, expected] of steps) {
    at = nextHand(at, standing.at, roster);
    assert.equal(at, expected, `${standing.at} with its roster ${roster}`);
  }
});

test('only a thread at hand carries tools', () => {
  assert.deepEqual(handOf('none', project, 'read'), { at: 'none' });
  assert.deepEqual(handOf('here', visit, 'read'), { at: 'elsewhere', thread });
  assert.deepEqual(handOf('elsewhere', home, 'unread'), { at: 'returning', thread: tools.scope });
  assert.deepEqual(handOf('returning', home, 'read'), { at: 'here', thread: tools.scope, tools });
});
