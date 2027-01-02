import { MessageId, ThreadId, TurnItemId } from '@t3tools/contracts';
import { defineFeatureOperation } from '@t3tools/plugin-api/feature';
import type { FeatureToolDeclaration } from '@t3tools/plugin-api/feature-release';
import * as Schema from 'effect/Schema';
import { strictStruct } from '../strictStruct.ts';

const Match = Schema.Literals(['literal', 'related']);
const ThreadPage = strictStruct({
  threadId: ThreadId,
  revision: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  cursor: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(4_096))),
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })),
});
const Position = strictStruct({
  binding: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  afterThreadId: Schema.optionalKey(ThreadId),
  page: Schema.optionalKey(ThreadPage),
});

export const recallPersonMessages = defineFeatureOperation({
  localId: 'person-recall', version: '1', scope: 'project', access: 'read',
  input: strictStruct({
    query: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(256)),
    threadId: Schema.optionalKey(ThreadId),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))),
    cursor: Schema.optionalKey(Position),
  }),
  output: Schema.Union([
    Schema.Struct({ state: Schema.Literals(['invalid-query', 'unavailable', 'conflict']) }),
    Schema.Struct({
      state: Schema.Literal('ready'),
      matches: Schema.Array(Schema.Struct({
        threadId: ThreadId, itemId: TurnItemId, messageId: MessageId, threadTitle: Schema.String,
        createdAt: Schema.String, match: Match, text: Schema.String, truncated: Schema.Boolean,
      })).check(Schema.isMaxLength(10)),
      skipped: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      next: Schema.NullOr(Position),
    }),
  ]),
  error: Schema.Never,
});

export const personRecallTool = {
  localId: recallPersonMessages.localId, access: 'read', operationId: recallPersonMessages.localId,
  title: 'Recall what a person said',
  description: 'Search original messages a person typed in this T3 project on web or phone, even in a delegated child or while its turn is running. Each result says whether it matched the exact words (literal) or another word form or near spelling (related). Quote a phrase to require it verbatim apart from case and whitespace. Returns individual messages with thread title, thread ID and item ID; t3_thread_read on that thread gives its link. Follow next as cursor with the same query, even after an empty page; restart without a cursor on conflict. Optional threadId restricts the search. Works with conversation summaries off and never calls a model.',
} as const satisfies FeatureToolDeclaration;
