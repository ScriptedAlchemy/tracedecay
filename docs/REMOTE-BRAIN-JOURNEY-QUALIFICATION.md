# Remote Brain journey qualification

Issue #3656 asked whether a lighter core interface or an optional deployment
boundary would improve usability for Remote Brain, decided after one
representative job was qualified on a live daemon. This record names the job,
what ran, what the result was, and the decision. It authorizes no remote
deployment change and no inspection of operator data.

This record is the Remote Brain half of the former
`WORK-AND-REMOTE-JOURNEY-QUALIFICATION.md`. The Work half described the
removed Work task/attempt orchestration and its `work_loop_journey`; that
product surface and its journey were deleted with the Work and named Workflow
removal, so the combined record was retired and the still-live Remote Brain
evidence moved here unchanged in substance.

## Evidence rules

- Every result below comes from spawned `tracedecay daemon run` processes
  under throwaway profiles and HOME directories. No run touched an operator
  profile or a live daemon.
- No adoption telemetry was read; reading it is not authorized here.
  Missing adoption data is not evidence that the job has no users, and this
  record makes no claim either way.

## Remote Brain: offline capture replayed to one authority

**Job.** A laptop keeps capturing observations while its owning authority is
unreachable, then replays them to that one fenced authority, queries the
shared result, and loses its credential when revoked.

**Harness.** `//crates/tracedecay-sdk:sdk_suite`, test
`remote_journey::a_laptop_captures_offline_and_its_frames_reach_one_fenced_authority_until_revoked`
in `crates/tracedecay-sdk/tests/sdk_suite/remote_journey.rs`, run with
`--include-ignored`. It spawns two daemons with their own HOME, profile, and
loopback TLS listener: a desktop that owns the Brain and a laptop that joins
it. Every leg goes through the daemons' published endpoints and the
`tracedecay` CLI.

**Result: qualified.** When this record was first written the job could not
run. The legs that existed passed, but no offline path connected them. The
first run of this journey then found that a drained frame could not be
replayed or queried (#3764). Every leg below passes on master plus this
change.

| Leg | What the journey asserts |
| --- | --- |
| Authenticate and enroll | The desktop operator provisions the laptop's node and the laptop enrolls over TLS with the grant credential. The grant carries capture, transfer, replay, query, discovery, and authority capabilities. |
| Single fenced writer | The desktop operator publishes the laptop node as the one writer at epoch 1, with the replay and query policies that admit its frames. |
| Join | `POST /remote-nodes/join` on the laptop adopts the desktop's committed enrollment, so the laptop serves the desktop's Brain, not its own. |
| Capture while offline | A join against an endpoint nothing listens on records the authority unreachable. Two captures on the laptop's own daemon are then admitted in sequence, each chained to the previous event. |
| Restart | The laptop daemon restarts and still holds both frames pending. The desktop daemon restarts on its profile, keeps its Brain, and keeps serving the node. |
| Ordered drain | `POST /remote-nodes/drain` sends both frames to the restarted desktop. The desktop acknowledges them in capture order, and the laptop's pending count drops to 0. |
| Replay | One `/remote/replay/pending` call replays both drained frames in sequence order. Each is `acknowledged`, committed under the published writer fence, and the desktop's pending count drops to 0. Sending the call again reports the same commit receipts and replays nothing. |
| Query | An exact-observation query on the desktop returns `found` for each frame, with the exact observation the laptop captured offline. |
| Revoke | `tracedecay remote revoke --node-id` on the desktop revokes the node's enrollment. Replay and query then refuse with authority reason `enrollment_revoked`. |
| No stranded frames | After revocation the laptop still captures offline. Its drain is refused, and the frame stays pending on the laptop instead of being dropped. |

The other spawned-daemon Remote tests also pass on the same tree. That covers
the four `remote_journey` tests, the five `production_daemon` tests
(untrusted trust root, failover with and without a published writer, a
laptop joining a desktop Brain), and the five `core_cli_suite` tests matching
`remote` (revoke, revoke of an unredeemed grant, enroll, failover refusal,
and the project handshake on a renamed remote store).

**Gaps found, all fixed.**

| Gap | Fix |
| --- | --- |
| Offline capture was never admitted on a running daemon (#3687). | #3739 |
| Nothing sent a node's pending frames to its authority (#3688). | #3744 |
| A node profile could not join another profile's Brain (#3689). | #3742 |
| No operator path revoked a node (#3690). | #3741, plus #3746 for unredeemed grants. |
| Protocol envelopes reported the authority unavailable after publication (#3691). | #3724 |
| A concealed 404 surfaced as an opaque SDK error, and a foreign-Brain refusal as a database error (#3692). | #3717 |
| A restarted daemon stopped serving its node stores (#3730). | #3732 |
| A drained frame could not be replayed or queried on the authority (#3764). | This change. |

The #3764 fix has three parts. Writer publication now also stores the query
policy for the writer's scope. Nothing had written that policy since its
writer was deleted as dead code, so every live query failed authorization.
Replay now projects into the writer fence's generation, which is the
generation a query asks for. A query now checks the writer fence the project
store holds instead of the store's unrelated ownership epoch. It reads at a
bounded commit frontier so the manifest gets a watermark, and it accepts a
replayed row that carries no repository capture.

**Operator steps.** The desktop operator runs 3 commands: provision the
node, publish the writer with its policies, and later revoke. The laptop
operator runs 3: enroll, join, and drain. The laptop's agent captures
offline with no operator step. Replay takes one guided call for every
drained frame (#3781), and query takes one call per observation.

**Cost.** The journey passed in 4.8 s to 5.0 s of test time across three
runs, including two daemon restarts. It made no provider request.

**Local alternative.** Each machine keeps its own profile and its own
memory. Observations a laptop captures offline never reach the desktop, and
nothing revokes a lost laptop's access to shared memory, because none is
shared.

## Decision

**No packaging split for Remote Brain.** The qualified journey shows why a
split would cost more than it saves. A replayed frame commits into the same
project session store that serves every local read, under a writer fence
that store holds. The query that reads it back goes through that same store,
and the enrollment, revocation, and spool records sit beside them in one
profile. A separately packaged Remote service would need its own store
authority for those records, which #3656 rules out. The optional boundary
already exists at runtime. The TLS listener binds only when the daemon is
started with `--remote-listen`, `--remote-tls-cert`, and `--remote-tls-key`
(`crates/tracedecay-cli/src/cli.rs`). Without those flags no Remote route is
reachable from the network, and the dashboard places Remote Brain inside
Settings rather than as a workspace. An operator who does not use Remote
Brain therefore already runs without it, and no build split is needed for
that. TLS identity, revocation, writer fences, ordered drain, pending
encrypted frames, and replay receipts all stay.

**Guided default path for Remote Brain: yes, for replay.** Replay used to
take one call per drained frame, each naming an event id from the drain
response. `POST /remote/replay/pending` (#3781) now replays every frame the
authority holds for the caller's enrollment, in sequence order, through the
same replay service, so each frame keeps its checks and receipt. It stops at
the first refusal, and a resend converges without a second commit.
Enrollment, join, and revocation are one command each and need no guided
path.

## Retained behavior

Nothing in this record removes or weakens: pending encrypted frames, replay
receipts, TLS identity and authentication, revocation checks, writer fences,
or ordered drain. Existing frames are not migrated or stranded.
