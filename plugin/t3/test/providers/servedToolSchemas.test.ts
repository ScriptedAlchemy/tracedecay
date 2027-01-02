import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import * as Effect from 'effect/Effect';
import { schemaProblems } from '../../../../scripts/check-tool-schemas.mjs';
import { traceDecayRelease } from '../../src/release.ts';
import { setupContext } from '../contextFixture.mjs';
import { mcpServer } from '../factsFixture.mjs';

// scripts/check-tool-schemas.mjs applies the same rule to the standalone server and the Pi extension.
test.skipIf(!process.env.T3_ROOT)('hosts accept the schema of every plugin tool that T3 serves', { timeout: 60_000 }, async t => {
  const host = await setupContext(t);
  const served = await host.run(Effect.gen(function* () {
    const { tools } = yield* mcpServer(host);
    const runtime = yield* host.Runtime.FeatureRuntime;
    return runtime.tools.map(({ name, declaration }: { name: string; declaration: { localId: string } }) =>
      ({ localId: declaration.localId, schema: tools.find(({ tool }) => tool.name === name)?.tool.inputSchema }));
  }));
  assert.deepEqual(served.map(({ localId }: { localId: string }) => localId).sort(),
    traceDecayRelease('', '').tools?.map(({ localId }) => localId).sort());
  for (const { localId, schema } of served) assert.deepEqual(schemaProblems(schema), [], localId);
});
