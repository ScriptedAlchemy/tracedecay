# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in tracedecay, please report it responsibly:

- **Email:** enzinol@gmail.com
- **GitHub:** Open a [private security advisory](https://github.com/ScriptedAlchemy/tracedecay/security/advisories/new)

Please do **not** open a public issue for security vulnerabilities. We aim to acknowledge reports within 48 hours and provide a fix or mitigation plan within 7 days.

## Supported Versions

Security fixes ship in the latest published release. Pre-release builds are
supported by updating to the latest pre-release; older prereleases and historical
major versions do not receive backports. Consult the repository Releases page
for the current version rather than assuming a pinned major line remains current.

## Security Model

### Source and persisted records

The native engine processes source files, paths, symbols and relationships
for the selected checkout. Treat analysis results, editor buffers and
citations as private project information. The MCP and LSP adapters use
stdio. MCP tools are read-only. A host with access can retrieve source
text and, when explicitly enabled, history and decisions.

Standalone history can hold decisions, feedback and captured conversation
text. Automation can store job settings, receipts and unpublished answers.
Keep those files in private directories outside version control. Grant
capture only for sessions whose content you intend to store. Revocation
stops collection. Erasure and checkpoint cleanup are separate operations.
See [data ownership](plugin/t3/OWNERSHIP.md) for cleanup and for handling
older profiles, which the standalone application cannot read or erase.

### Network and trust boundaries

The optional dashboard listens on an ephemeral port on `127.0.0.1`.
The API checks the host, origin and bearer token. Anyone able to use the
printed private URL can access the selected checkout and save decisions
when history is enabled. Keep the URL out of logs and stop the listener
when done. Loopback checks do not isolate programs running as the same user.

Standalone generation requires an explicitly selected loopback llama.cpp
service. Only enable it if you trust that service with the selected text.
T3 controls its own task provider, storage and delivery. Review the host's
provider settings before enabling generation. If a send is uncertain,
review the receipt before authorizing another attempt.

### Release integrity

Download the matching [release](https://github.com/ScriptedAlchemy/tracedecay/releases)
and follow the [installation guide](docs/USER-GUIDE.md#installing-tracedecay).
The standalone command has no built-in updater.

**Installer provenance:** `install.sh` checks same-release SHA-256 sums and uses
`gh attestation verify` to verify build provenance against the configured release
workflow. Missing verification fails installation unless the operator explicitly
opts into the documented unattested install path. Checksums alone establish
consistency, not independent publisher authenticity. Other distribution/update
paths have their own verification; do not assume installer checks apply to all
paths.

**Release component inventory:** Each platform archive and MCPB is accompanied by a
platform-specific SPDX 2.3 inventory asset. The inventory names and SHA-256 hashes
both final package files and every member of the standalone package inside them; `SHA256SUMS` and the release build-provenance attestation
cover the downloaded inventory asset itself. `NOASSERTION` licenses or unknown
sources are explicitly annotated for review. The inventory is a traceability report,
not a license scan or a claim that all components have been legally reviewed.

**Windows:** The release archive's native engine is unsigned. Archive checksums and build-provenance attestations do not provide a code signature.

### Unsafe code

Unsafe Rust and FFI exist in several owners, including private filesystem
identity/platform primitives (`crates/tracedecay-private-fs`), tree-sitter grammar
bindings (`crates/tracedecay-code-extraction/src/ts_provider.rs`), and platform
runtime integrations. This is not an exhaustive inventory. Review the relevant
platform implementation and its invariants when changing those boundaries;
an old count of unsafe sites is not a security guarantee.

## Best Practices

- Keep private databases, automation outputs and local credentials out of source control.
- Review the [changelog](CHANGELOG.md) and install the latest release for security fixes.
- Before replacing a prior installation, complete any required exports and erasure using its original owner.

## Scope

Returning symbol names and file paths from the selected checkout is expected
behavior. Report any unintended disclosure across checkout or consent boundaries.
