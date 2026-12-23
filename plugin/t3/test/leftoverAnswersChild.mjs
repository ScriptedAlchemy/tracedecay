import * as Effect from 'effect/Effect';
import { fixtureHost } from './fixtureHost.mjs';

// Runs a server on a seeded store until the parent test kills it.
const [projectId, root] = process.argv.slice(2);
const host = await fixtureHost({ after() {} }, projectId, undefined, root);
await host.run(Effect.never);
