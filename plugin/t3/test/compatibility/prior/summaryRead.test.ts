import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { ConversationSummaryExpandInput } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';

test('the fork accepts at most 24 sources in an expansion request', () => {
  const parseRequest = Schema.decodeUnknownSync(ConversationSummaryExpandInput);
  const request = { projectId: 'project', threadId: 'thread', summaryId: 'summary:' + 'a'.repeat(64) };
  assert.equal(parseRequest({ ...request, limit: 24 }).limit, 24);
  assert.throws(() => parseRequest({ ...request, limit: 25 }));
});
