---
name: managing-session-context
description: Use when the user asks what an earlier T3 conversation said or needs a handoff grounded in the original messages.
disable-model-invocation: true
---

# Recover context from T3 threads

For a known thread, start with `t3_thread_read`. Check any generated summaries
against the original messages named in `itemIds`.

Otherwise, use `t3_thread_search` in the relevant project and environment with
distinctive words or a quoted phrase. A `relatedBy` hit can come from a citation
even when the message uses different words. Read the hit with `t3_thread_read`,
its `threadId`, `itemId` and `view: "activity"`. For truncated text, pass
`nextTextOffset` back as `textOffset` on that item.

For saved project summaries, discover TraceDecay's summary tools by description
in T3. Follow their source citations. Leave generation and permissions unchanged.

**Report** the original speaker's words or a labeled paraphrase. Cite the
returned thread `link` verbatim and identify the source item. For a handoff,
separate completed work from open questions. Flag missing, changed or
inaccessible messages and leave gaps unquoted.
