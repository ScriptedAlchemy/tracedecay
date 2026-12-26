# Archived provider normalization fixtures

These redacted records and canonical envelopes document the retired transcript
importers. The store projection test still uses the Codex goal envelope. It
checks how the store projects an existing record, without exercising capture.

The standalone application accepts events delivered by registered hooks.
Use [recorded host events](../packaged_host_events) and the
[installed hook tests](../../../plugin/t3/test/providers/providerHook.test.ts) to
check current capture behavior. A transcript record does not establish
permission to read a session.
