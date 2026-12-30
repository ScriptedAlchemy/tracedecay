import * as Context from 'effect/Context';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import { collectionId } from '../src/curation/reviewReceipt.ts';
import { fixtureHost } from './fixtureHost.mjs';

// Pause after the real commit, before cleanup can advance to the next receipt.
const stopAfterCommit = (infrastructure, { FeatureProjectWorkers }) => Layer.effectContext(Effect.gen(function* () {
  const services = yield* Layer.build(infrastructure);
  const workers = Context.get(services, FeatureProjectWorkers);
  return Context.add(services, FeatureProjectWorkers, {
    ...workers,
    register: input => workers.register({
      ...input,
      projectStorage: { ...input.projectStorage, writer: {
        commit: (collection, request) => input.projectStorage.writer.commit(collection, request).pipe(
          Effect.tap(() => collection === collectionId ? Effect.callback(() => {
            process.send('answer-cleared');
          }) : Effect.void),
        ),
      } },
    }),
  });
}));

process.once('disconnect', () => process.exit(1));
const [projectId, root] = process.argv.slice(2);
const host = await fixtureHost(undefined, projectId, undefined, root, stopAfterCommit);
await host.run(Effect.never);
