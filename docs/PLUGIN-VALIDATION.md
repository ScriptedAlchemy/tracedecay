# Plugin and skill validation

The host bundles share one source tree, [`plugin/`](../plugin). Each host loads it
through its own manifest. The [host connection guide](../plugin/README-host-bundles.md)
lists what each host loads.

The [plugin validation workflow](../.github/workflows/plugin-validation.yml) runs these
checks when a file they cover changes.

| Check | What it catches |
| --- | --- |
| Manifest schema | A Cursor manifest that does not match the [vendored schema](../tests/fixtures/cursor-schemas), or any bundle JSON file that does not parse. |
| Claude native validation | A bundle that `claude plugin validate plugin --strict` refuses. |
| Agent guidance | A skill, agent, command, rule, README or manifest that names a TraceDecay tool, request operation, option or command the application does not provide. |

## Check agent guidance

```sh
pnpm install --frozen-lockfile
node scripts/check-agent-guidance.mjs
node --test tests/agent_guidance_check_test.mjs
```

The check starts the standalone application from source and reads MCP `tools/list`,
`--list-operations` and the Pi extension's tool registrations. It needs no native
addon. There is no list of allowed names to maintain. When you rename or remove a
tool, update the guidance in the same change.

The check covers names. It does not judge whether the advice is good, and it cannot
see a retired capability described in plain words. Run each documented command once
against a disposable checkout when you change it.

## Check tool schemas

```sh
node scripts/check-tool-schemas.mjs
node --test tests/tool_schema_check_test.mjs
```

The Repository gates run this check on every tool that the MCP server and the Pi
extension offer. It fails when a tool's input schema is not a plain object.
Claude Code leaves out a tool with `anyOf`, `oneOf` or `allOf` at the root, and Pi
sends a Claude model such a tool without its arguments. Describe a request with
several shapes through `requestSchema`. Its decoder still refuses a wrong call.
The [served tool test](../plugin/t3/test/providers/servedToolSchemas.test.ts) applies the
same rule to the tools T3 serves for the plugin.

## Add or change a skill

1. Put the skill in `plugin/skills/<skill-name>/SKILL.md`. Match `name` to the directory.
2. Use only `name`, `description`, `allowed-tools`, `license` and `metadata` in the
   frontmatter. Other keys fail in at least one host. Set `opencode/slash: "true"`
   under `metadata` so OpenCode offers the skill as a command.
3. Start the description with "Use when" and say what the user is asking for. End it
   with "Load this skill before the first tool call."
4. Give the exact tool and request for each step. Keep the body short and close it
   with a `**Report:**` paragraph that says what to return and what not to claim.
5. Add a command under `plugin/commands/` only for a workflow no skill triggers on.

## Refresh the vendored schemas

`plugin.schema.json` and `marketplace.schema.json` are copies from
[cursor/plugins](https://github.com/cursor/plugins). `mcp.schema.json` and
`hooks.schema.json` are written from Cursor's [MCP](https://cursor.com/docs/context/mcp)
and [hooks](https://cursor.com/docs/hooks) references because Cursor publishes no schema
for them. Record the upstream revision in the commit message. If a bundle no longer
validates after a refresh, fix the bundle in the same change.
