# Historical fact-store scenarios

The scenarios record the inputs, prompts, and assertions for the retired daemon
fact store and curation pipeline. The deterministic suite asserted across its
profile SQLite schema. The real-model runner required the Rust CLI, its Cursor
installer, and a private daemon socket. Both journeys ended with the daemon
cutover.

Current durable decision coverage uses the installed CLI, SDK, and dashboard.
The installed package test saves a decision through the SDK, reopens it through
the CLI and dashboard, and checks source revisions and stale writes.

The scenario taxonomy and several prompts are adapted from the
[mnemon harness](https://github.com/mnemon-dev/mnemon) at commit `41a9612`,
licensed under Apache-2.0.
