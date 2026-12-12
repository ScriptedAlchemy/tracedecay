# TraceDecay for T3 Code

The project page shows the current squad. The workspace panel can also open an exact pending request in T3. T3 checks project membership, the live request and permissions. The plugin cannot answer, launch or approve work.

Standalone users can open `/agents` in the TraceDecay dashboard. Its session tree supplies retained observations. Live requests and current operations require host evidence. The original views remain available at `/agents?view=topology` and `/agents?view=timeline`.

## Explore the squad

Village shows up to four agents on each street. Use the roster to find someone on another street. Selecting a creature, its name or a roster entry opens the same inspector. Drag to orbit, use the zoom controls to look closer and press Escape inside the village to return. Delegation links connect visible residents on the same street. The inspector lists the recorded parent and delegates across streets.

The number beside a name counts active operations. A separate exclamation mark flags a pending request. Check Attention for its owner, attribution and response capability. Map gives a project overview and remains available when WebGL 2 cannot run. The village respects reduced motion, pauses when hidden and stops drawing when work settles.

## Build and check a development release

Use a T3 checkout with the federation and project-scoped operation contracts from [the consolidation PR](https://github.com/ScriptedAlchemy/t3code/pull/281). Install its workspace dependencies and the TraceDecay dashboard dependencies first. Run these commands from the TraceDecay root with Node 24 or newer.

```sh
node plugin/t3/build.mjs "$T3_ROOT"
dashboard/node_modules/.bin/tsc -p plugin/t3
node --test plugin/t3/test/squad.test.mjs
```

The build links the host's installed dependencies into the plugin's ignored `node_modules` directory. It emits a Node remote under `dist/node` and a web remote under `dist/web`, both inside `plugin/t3`. Use `--prepare` to set up imports without emitting either remote.

Serve the entire Node output through T3's loopback artifact host and stage the entire web output on the web host's origin. Generate the selection with the actual manifest URLs. For example, a host listening on port 41234 with a web deployment under `/federation/tracedecay` would use this command.

```sh
node plugin/t3/selection.mjs http://127.0.0.1:41234/mf-manifest.json /federation/tracedecay/mf-manifest.json
```

Use the same release in the server's `T3CODE_FEATURE_PLUGINS` and the web build's `VITE_T3CODE_FEATURE_PLUGINS`. Merge the entry into any existing selection and retain the other plugins. The command writes JSON to standard output. It leaves the running host and installed selections alone.

## Evidence and limits

The worker reads canonical host records and stores a per-project checkpoint and bounded thread summaries. These include display names, operation labels, pending request reasons, identities and statuses. Raw transcripts, native item references and tool output bodies stay out of the collection. Removing a thread removes its summary on catch-up. Disabling the worker stops updates and does not purge the collection.

A multi-commit rebuild withholds the checkpoint until it finishes. Incomplete reads are labelled. Multiple invalidations can be coalesced, so the page cannot reconstruct an exact replay. The project page is read-only. Open the workspace panel in a conversation to follow a request. The panel refreshes after activity and checks the stored revision every five seconds while visible.

These remotes cover the squad. The embedded code index, cited knowledge retrieval, packaging for distribution and mobile workspace entry are separate integration work.
