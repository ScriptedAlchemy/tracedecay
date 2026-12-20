# TraceDecay concept application

This is the complete existing React/Rsbuild concept application imported from
`ScriptedAlchemy/td-brain-demo` at `727a9096db4c5053a67d04a03d1377e41f7470dd`.
Continue its implementation here. The original fourteen workspaces, navigation,
view states, recorded profile exports, fixture scenarios and checks are retained.

The [parent concept folder](../README.md) contains the briefs and design plates.
Extend the components in `src/` rather than rebuilding screens as separate HTML
pages. Do not duplicate the plates in this app.

```sh
npm ci
npm run dev
# http://127.0.0.1:5195/

npm run build
npm run typecheck
```

The build is emitted to ignored `dist/` with relative assets and can also be
served under this folder by a static HTTP server. Dependencies and build output
are not source artifacts.

## Existing screens

Use `?surface=brain|explorer|loom|sessions|agents|code|knowledge|delivery|automations|observatory|costs|settings|work|workflows`.
Loom and Delivery use `state=01`, `02`, etc. Brain retains its overview, hover,
repository zoom, scoped, synapse, firing-tree and neuron-lab views. The structural
atlas remains accessible in recorded Brain, including churn and exact duplicates.

- `data=snapshot` is the default. It uses recorded exports and labels unavailable data.
- `data=fixture` opens labeled authored scenarios and local interactions.
- Dense Loom: `?surface=loom&state=04&data=fixture&loom_source=design&loom_page=full`.
- Proximity: add `&loom_lens=proximity` to the dense Loom URL.

`profile-pack/` is intentionally absent from the tree (operator-profile data
exposure; gitignored). Do not re-commit a live `~/.tracedecay` export there.
`src/structure/snapshot.json` and other in-repo JSON are concept fixtures only,
not a live daemon connection. Delivery admits only tracked/indexed evidence, not
the broad offline GitHub audit.

## Images and checks

[Application screenshots](../screenshots/README.md) are separate from the
[design plates](../GALLERY.md). Refresh captures from this directory:

```sh
BASE_URL=http://127.0.0.1:5195 node scripts/capture-ui.mjs
BASE_URL=http://127.0.0.1:5195 node qa/surface-shell.mjs
BASE_URL=http://127.0.0.1:5195 node qa/workspace.mjs
BASE_URL=http://127.0.0.1:5195 node qa/profile-pack.mjs
BASE_URL=http://127.0.0.1:5195 node qa/loom-proximity.mjs
```

Set `OUTPUT_DIR` to keep temporary captures out of the final screenshot collection.

### Optional profile exports

The app builds without `profile-pack`. Private exports are never compile-time
imports. An operator may supply `window.TRACEDECAY_PROFILE_PACK` before the app
module loads. Use paths relative to `profile-pack/` as keys and parsed JSON as
values. Supply session, message-spine and slim observation exports as arrays.
For the recorded Brain registry, supply `manifest.json` as an object with a
`projects` array. Optional `<project-id>/branch-meta.json` objects provide branch
recency through `branches`.

Brain and the Ubuntu selector label missing exports as unavailable. The
repository atlas uses tracked Git structure and opens without a profile pack.
Use `?data=fixture` for the tracked design scenarios. The firing tree requires
TraceDecay session rows. Never commit real profile exports or embed them in a
shared build.
