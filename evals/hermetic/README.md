# Hermetic eval scoring

This directory retains the scorers, corpora, and fixtures for historical
Claude Code and Codex evaluations. The former shell runner installed the Rust
CLI plugin, initialized a daemon profile, and called daemon tools. The installed
Effect MCP comparison is in [Agent adoption of installed MCP](../agent_adoption/README.md).

The scorer grades recorded turns using the completion status, transcript,
scenario expectations, and observed verification result. Claude Code evidence
uses the exact session and project reported for that invocation. Missing or
ambiguous transcript evidence produces an error. The scorecard aggregates
pass, fail, and error separately. The archived fact-store and tool-argument
corpora depended on the retired daemon API.

Run the offline scorer and scorecard tests through
`scripts/dev bazel test //evals/hermetic:score_test //evals/hermetic:scorecard_test`.
