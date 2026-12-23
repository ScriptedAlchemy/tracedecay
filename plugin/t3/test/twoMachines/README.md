# Check a release between two machines

`peerActivityPaired.test.mjs` pairs two hosts in one process. This check runs the same cases between a Linux x64 host and a macOS arm64 client, then repeats them with whole T3 servers and installed companions. Repeat it after a release.

You need a third machine that reaches both over ssh with a key. The two test machines do not need to reach each other. `run.mjs` joins them with ssh tunnels that end with the run, because T3 refuses to send a link's credentials over plain HTTP to a LAN address. Everything on both machines stays in `~/td-work-td-pair`, listens on loopback and uses ports 47311 and 47312. A T3 already running there is not touched.

## Prepare

Build or download a companion for each platform from the same TraceDecay commit ([one target](../../DISTRIBUTION.md#produce-one-target)). T3 refuses linked reads between different releases. Build `apps/web` of the pinned T3 once, on any machine.

```sh
cd plugin/t3/test/twoMachines
./prepare.sh "$HOST" "$COMMIT" "$LINUX_COMPANION" "$T3_WEB_DIST"
./prepare.sh "$CLIENT" "$COMMIT" "$MAC_COMPANION"
```

The host needs unprivileged user namespaces for the restart without internet. Check with `unshare --map-current-user --net true`.

## Run

```sh
node run.mjs "$HOST" "$CLIENT" "$EVIDENCE"
```

Name stages after the evidence directory to run only those.

| Stage | What it does |
| --- | --- |
| `paired` | Runs the cases of `peerActivityPaired.test.mjs` with each half on its own machine: named destination, no second hop, deny, cancel, revoke, pair again and disconnect |
| `paired-offline` | The same cases with the destination in a network namespace without internet |
| `installed` | Installs the companions in two disposable T3 profiles, links them and makes linked reads from a running agent turn. A browser on the client then opens the world, a symbol, a decision and a request. The host restarts without internet and all of it repeats under the same pairing |

T3 gives a plugin 10 seconds to start and otherwise runs without it until the next restart. Use a machine with spare capacity. The run tries up to six starts and reports how many it needed under `starts`.

The agent is `agent.mjs`, a script. No model is called. Both projects are synthetic.

The host restarts in a network namespace that has only loopback. A Unix socket is the one way in, so the machine itself stays online. `online.mjs` records that the process cannot reach the internet.

T3 opens a source line only where it mounts its source dialog. In a conversation it mounts none, so **Open** from the code tools there is refused, and `sourceFromConversation` in `steps.json` records what the user saw. The project page opens the cited file of a decision.

During each browser visit the run checks that every plugin file the client received is a web file of the installed release with the same SHA-256, that the server files answer 404, that a host process loads the addon the release declares, and that no process of the client's browser has an addon open.

`installed.json`, `paired.log`, the server logs and the screenshots land in the evidence directory. Look at the screenshots. The run stops its own servers and removes their profiles, also when it fails or is interrupted. Remove `~/td-work-td-pair` on both machines when you are done.
