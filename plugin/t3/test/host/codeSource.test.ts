import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import { AuthOrchestrationReadScope } from '@t3tools/contracts';
import * as Effect from 'effect/Effect';
import { hostCode, symbol } from '../hostCodeFixture.mjs';

test.skipIf(!process.env.T3_ROOT)('the thread source tool reads one saved declaration or range only with filesystem access',
  { timeout: 30_000 }, async t => {
    const { host, scope, workspaceRoot } = await hostCode(t);
    await host.run(Effect.gen(function* () {
      const runtime = yield* host.Runtime.FeatureRuntime;
      const tool = runtime.tools.find((row: { declaration: { localId: string } }) => row.declaration.localId === 'code-source');
      assert.ok(tool);
      const { environmentId, threadId } = scope;
      let sequence = 0;
      const invoke = (input: object, principal = host.principal) => runtime.invokeTool({
        name: tool.name, environmentId, threadId, input, requestId: 'source-' + ++sequence,
      }, principal);
      const range = { path: symbol.filePath, startLine: 2, endLine: 2 };
      const viewer = { sessionId: 'viewer', scopes: [AuthOrchestrationReadScope] };
      yield* invoke(range, viewer).pipe(Effect.flip);
      yield* invoke({ ...range, repository: 'foreign' }).pipe(Effect.flip);
      yield* invoke({ ...range, checkoutPath: workspaceRoot }).pipe(Effect.flip);
      const lines = (yield* invoke(range)).value;
      assert.equal(lines.state, 'range');
      assert.equal(lines.checkoutPath, workspaceRoot);
      assert.equal(lines.text, '  return "hello";\n');
      const declaration = (yield* invoke({ symbol: { ...symbol, line: 2 } })).value;
      assert.equal(declaration.state, 'source');
      assert.equal(declaration.digest, lines.digest);
      assert.equal(declaration.text, 'export function greet() {\n  return "hello";\n}\n');
    }));
  });
