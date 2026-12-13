---
name: discovering-tracedecay
description: Use when you know the task but not which TraceDecay tool or operation covers it, including memory and administration tasks. Skip when routing-tracedecay already names a call for the question. Load this skill before the first tool call.
metadata:
  opencode/slash: "true"
---

# Discovering TraceDecay

The default MCP catalog lists eligible tools by name in `tools/list`. Some
are stubs with a short description and an open schema. Use the host's tool
search when it defers full schemas. Run `tracedecay tool <name> --help` to
inspect parameters without calling the tool.

Call a stub by name when you know the arguments. The next `tools/list`
includes its full schema. If the host keeps the original list, rejected
calls include the full input schema. Follow the usual approvals before
calling a tool that can make changes.

A filtered catalog profile can omit names. If the host blocks calls to
omitted tools, use the CLI for a permitted operation or start a session with the
default catalog. `--full-tool-list` supplies full schemas for the selected
catalog. Tool visibility and approvals are independent.

Choose by the missing evidence: exploration locates code; tracing follows call
relationships; impact connects changes to dependents and tests; review evaluates
a diff; editing handles structural mutation. Durable facts and raw session
history have separate stores and retrieval workflows. When the moment is clear
and the tool is not, read `routing-tracedecay` and make the one call it names.

MCP and the generic CLI adapt the same daemon operations. A failed MCP transport
does not establish daemon failure; see `using-the-cli` when transport matters.

For project and multi-root identity, configuration changes, Context Scout
controls, or storage recovery, read
[administration authority](references/administration-authority.md).

**Report:** the skill or operation that covers the task and the one call to make
next. Do not list the catalog.
