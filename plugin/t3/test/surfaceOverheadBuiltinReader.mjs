// Run T3's own code reader in its own process. The chosen T3 checkout can have other
// module versions than the host, so everything here loads from T3_BUILTIN_ROOT.
// One JSON request per line on stdin, one reply per line on stdout.
import { createRequire } from 'node:module';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { T3_BUILTIN_ROOT, T3_BUILTIN_BIN, TD_BUILTIN_CHECKOUT, TD_BUILTIN_STATE } = process.env;
const app = join(T3_BUILTIN_ROOT, 'apps/server');
const require = createRequire(join(app, 'package.json'));
const load = name => import(pathToFileURL(join(app, 'src', name + '.ts')));
const dependency = name => import(pathToFileURL(require.resolve(name)));
const [Effect, Layer, NodeServices, NodeCrypto, SecureRandom] = await Promise.all(['effect/Effect', 'effect/Layer',
  '@effect/platform-node/NodeServices', '@effect/platform-node/NodeCrypto', 'effect/crypto/SecureRandom'].map(dependency));
const [CodeIntelligence, Layout, Locks, Projects, Projection, Paths, Entries, Settings, Config, Git, Vcs] = await Promise.all([
  'project/knowledge/CodeIntelligence', 'project/knowledge/codeIndexLayout', 'project/knowledge/codeIndexLocks', 'orchestration-v2/ProjectStore', 'orchestration-v2/ProjectionStore',
  'workspace/WorkspacePaths', 'workspace/WorkspaceEntries', 'serverSettings', 'config', 'vcs/GitVcsDriver', 'vcs/VcsProcess',
].map(load));
// The package exports this module to `import` only, so `require.resolve` cannot find it.
const HostProcess = await import(pathToFileURL(join(T3_BUILTIN_ROOT, 'packages/shared/src/HostProcess.ts')));
const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, SecureRandom.layerWebCrypto);

const projectId = 'surface-builtin';
await mkdir(TD_BUILTIN_STATE, { recursive: true });
const launcher = join(TD_BUILTIN_STATE, 'analysis');
// Installed T3 launches its built bundle. Running the sources would add their type stripping to every query.
await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" --liftoff-only "${T3_BUILTIN_BIN}" "$@"\n`);
await chmod(launcher, 0o755);
const dependencies = Layer.mergeAll(
  Layer.mock(Projects.ProjectStoreV2)({ get: () => Effect.succeedSome({ projectId, workspaceRoot: TD_BUILTIN_CHECKOUT, deletedAt: null }) }),
  Layer.mock(Projection.ProjectionStoreV2)({}),
  Layer.mock(Entries.WorkspaceEntries)({}),
  Paths.layer, Git.layerVcs.pipe(Layer.provide(Vcs.layer)), Settings.layerTest(),
  Config.layerTest(TD_BUILTIN_CHECKOUT, join(TD_BUILTIN_STATE, 'home')),
  Layer.succeed(HostProcess.ExecutablePath, launcher), Layer.succeed(HostProcess.IsExecutable, true),
);
await Effect.runPromise(Effect.gen(function* () {
  const reader = yield* CodeIntelligence.CodeIntelligence;
  const { codeIndexDir } = yield* Config.ServerConfig;
  const execute = Effect.runPromiseWith(yield* Effect.context());
  const operations = {
    query: query => reader.query({ projectId, query }),
    // Wait for the build a query already asked for. `refresh` would ask for a second one
    // and charge it to the same query.
    settle: () => Effect.promise(async () => {
      const root = Layout.indexRootFor(codeIndexDir, TD_BUILTIN_CHECKOUT);
      while (Locks.isBuildRunning(root)) await sleep(25);
      return { generation: Layout.readPublishedGeneration(root) };
    }),
  };
  const reply = row => process.stdout.write(JSON.stringify(row) + '\n');
  reply({ ready: true, codeIndexDir });
  yield* Effect.promise(async () => {
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, input } = JSON.parse(line);
      reply(await execute(operations[method](input)).then(value => ({ value }), error => ({ error: { code: error._tag, message: error.message } })));
    }
  });
}).pipe(Effect.provide(CodeIntelligence.layer), Effect.provide(dependencies), Effect.provide(platform), Effect.scoped));
