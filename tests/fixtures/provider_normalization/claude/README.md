# Archived Claude transcript inputs

`assistant_tool_use.input.json` matches the real Claude Code transcript shape
(type/sessionId/uuid/message.id/content[] with text + tool_use).

`assistant_thinking_text_tool_use.input.json` is a payload-redacted production
record whose observed block order is `thinking`, `text`, `tool_use`. Provider
keys and nesting are preserved. Authored text, reasoning, signature, tool ID,
and arguments are fixture-safe replacements.

The two `compact_summary_pair` fixtures record a `system/compact_boundary`
with `compactMetadata.preservedSegment.anchorUuid`, followed by a synthetic
`user` record with `isCompactSummary:true`, `isVisibleInTranscriptOnly:true`,
and the documented continuation wrapper around the summary body. The old
importer used these records to check summary pairs. The current Claude hook
accepts delivered fields only.
