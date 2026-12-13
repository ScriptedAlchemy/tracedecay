# Retiring the Remote Brain transport without losing data

T3 paired environments serve bounded hosted activity reads. This guide
explains how an operator can stop serving standalone Remote Brain
on a profile without stranding offline captures, replay state or exact-query
data, and which workflows still need the transport. It changes no default.
Nothing here deletes or exports a store.

## What stays where

Hosted mode needs no TraceDecay daemon, listener, profile database or host
hook. The installed CPA v2 / TraceDecay v7 pair served a hosted code read with
a `tracedecay` shim that recorded zero invocations, and no profile or hook
directory appeared. Standalone keeps its own profile and works without T3.

The Remote Brain TLS listener binds only when the daemon runs with
`--remote-listen`, `--remote-tls-cert` and `--remote-tls-key`. Stopping it does
not delete anything. These records stay in the profile either way:

- brain, node and enrollment identities, with grant and enrollment revisions
- revocations, including revoked unredeemed grants
- writer fences, replay policy and query policy
- encrypted spool frames with their sequence and predecessor event ids
- replay receipts and commit sequences
- replayed observations in the project session store
- remote deletion records

## Workflow disposition

| Workflow | Disposition |
| --- | --- |
| Hosted thread-activity reads across machines | Use T3 paired environments. No Remote Brain service is involved. |
| Offline capture on a joined node | Keep. Captures stay pending while the authority is unreachable, through a restart and a restart without the listener. Drain them before retiring the node. |
| Ordered drain, replay and replay-pending | Keep while any profile reports pending, quarantined or gapped frames. These are the only supported paths that settle a frame. |
| Exact observation query | Keep the listener for this workflow. A replayed observation was not returned by `tracedecay sessions search` on the authority in the rehearsal. The remote query is the only read path that has been shown to return it. |
| Failover and revocation | Keep. A revoked node keeps capturing offline, and its refused drain leaves the frame pending. |
| Project and profile memory, session history | Unaffected. They never used the Remote Brain transport. |

## Transition procedure

Run each step with the profile's own environment (`TRACEDECAY_DATA_DIR`, or
the operator's normal profile). Request files are typed
`RemoteProtocolRequestV1` JSON, as in `tracedecay remote --help`.

1. Check readiness. This step only reads state:

       python3 scripts/remote-brain-retirement-check.py --manifest before.json
       python3 scripts/remote-brain-retirement-check.py --data-dir <profile> ...

   Exit 0 means every profile is `unused` or `clear`. Exit 2 (`blocked`)
   lists pending, quarantined, gapped, recovering or failing-over state and the
   step that clears it. Exit 3 (`unknown`) means the daemon or its status read
   was unavailable, incomplete or malformed. Keep the listener in place.
2. On each joined node with pending frames, while its authority is reachable:

       tracedecay remote drain --endpoint https://<authority>/remote/ \
           --credential-file enroll.bin --trust-root-file root.pem \
           --request-file discovery.json --json

   Frames transfer in capture order. Each one leaves the node's spool only
   after the authority acknowledges it.
3. On the authority, replay everything it holds for that enrollment:

       tracedecay remote replay-pending --endpoint https://<authority>/remote/ \
           --credential-file enroll.bin --trust-root-file root.pem \
           --request-file replay-pending.json --json

   Each frame commits once under the published writer fence. A resend returns
   the same receipts and commits nothing.
4. Optionally confirm individual observations with `tracedecay remote query`.
5. Check every profile again. A clear result covers pending work only.
   If no caller needs exact queries or other listener services, the daemon
   may run without `--remote-listen`. Restarting with the same listener flags serves
   the same Brain, enrollment, fences and replayed observations again.

## Known hazard: a frame replay can never settle

A captured observation that reuses a sanitization receipt id with a different
payload passes capture and drain. Replay then answers
`remote.authority_unavailable` with `retry: after_delay` on every attempt.
`replay-pending` fails as a whole and returns no `stopped_at`, so every later
frame for that enrollment stays pending. No frame is lost: the authority keeps
both frames pending, and the readiness check reports the profile as `blocked`.
Do not discard these frames to unblock retirement. Keep the listener until a
fix reports the refusal as terminal or quarantines the frame.

## Evidence

The loopback rehearsal used two disposable profiles with the installed
binary, per-process loopback-only sandboxes and the repository test TLS
fixtures. It covered enroll, join, offline capture, tampered-capture refusal,
restart without the listener, re-enable, ordered drain, idempotent replay,
exact query before and after the authority ran without its listener, the
poison frame, and revocation with the frame kept pending. The SDK journey in
[REMOTE-BRAIN-JOURNEY-QUALIFICATION.md](REMOTE-BRAIN-JOURNEY-QUALIFICATION.md)
remains the source-tree qualification of the same job.
