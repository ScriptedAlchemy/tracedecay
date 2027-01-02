# Evaluations

The [installed MCP comparison](agent_adoption/README.md) runs Claude Code
or Codex against a standalone package. Only scenarios marked
`"surface": "standalone"` are eligible for live runs.

| Offline check | What it exercises |
| --- | --- |
| [Grader tests](agent_adoption/selftest.py) | Transcript parsing, neutral prompts and task outcomes for both hosts |
| [Discovery replay](agent_adoption/discovery_replay.py) | Which first requests the installed catalog supports, which it refuses and which tasks need no call |
| [Stock edit tests](agent_adoption/stock_check_selftest.py) | Whether a captured edit preserves inventory behavior when compiled and run with Bazel |
