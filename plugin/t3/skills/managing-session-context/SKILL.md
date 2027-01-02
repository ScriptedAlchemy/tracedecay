---
name: managing-session-context
description: Use when the user asks what an earlier T3 conversation said or needs a handoff grounded in the original messages.
disable-model-invocation: true
---

# Recover context from T3 threads

When asked **what a person said**, use TraceDecay's `person-recall` in the right
project and environment. Search with distinctive words or a quoted phrase.
It finds original web and phone messages, including in a running delegated
thread, without relying on summaries. Add `threadId` if you know the thread.
Each result says whether it matched your exact words or another word form
or near spelling. Continue
with `next` as `cursor` even after an empty page. On `conflict`, restart without
a cursor. A related result is a suggestion; check its original text.

For other speakers, use `t3_thread_search` to find the thread, or `t3_thread_read`
if you know it. A `relatedBy` hit can come from a citation even when the message
uses different words. Read the result with `t3_thread_read`, its `threadId`,
`itemId` and `view: "activity"`. For truncated text, pass `nextTextOffset` back
as `textOffset` on that item. Check summaries against their original messages.

For saved project summaries, discover TraceDecay's summary tools by description
in T3. Follow their source citations. Leave generation and permissions unchanged.

**Report** the original speaker's words or a labeled paraphrase. Cite the
returned thread `link` verbatim and identify the source item. For a handoff,
separate completed work from open questions. Flag missing, changed or
inaccessible messages and leave gaps unquoted.
