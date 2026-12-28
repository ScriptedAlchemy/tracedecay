import assert from 'node:assert/strict';
import { test } from '@rstest/core';
import type { FeatureClient } from '@t3tools/plugin-api/feature-client';
import * as Schema from 'effect/Schema';
import { CodeLineageResult, type LineageEdit } from '../../src/lineage/definition.ts';
import { editedSymbol, readSymbolBench } from '../../src/residentBench.ts';
import { ThreadSummary } from '../../src/schema.ts';
import { file, lineage, resident, scope } from '../residentEvidenceFixture.mjs';

// `load` covers lines 1–3 and `run` lines 5–7 of one verified file.
type Hunk = LineageEdit['hunks'][number];
type Patch = Partial<CodeLineageResult> & { edit?: Partial<LineageEdit>; hunks?: Hunk[] };
const decodeLineage = Schema.decodeUnknownSync(CodeLineageResult);
const decodeActor = Schema.decodeUnknownSync(ThreadSummary.fields.actors.value);
const id = 'edit-1', threadId = scope.threadId, read = () => decodeLineage(lineage(threadId, [[id, ['sym-load']]]));
const firstEdit = (result: CodeLineageResult) => {
  const [edit] = result.edits, hunk = edit?.hunks[0];
  assert.ok(edit && hunk);
  return { edit, hunk };
};
const firstSymbol = (result: CodeLineageResult) => {
  const [symbol] = result.symbols;
  assert.ok(symbol);
  return symbol;
};
const change = (patch: Patch, hunk: Partial<Hunk> = {}) => {
  const result = read();
  const { edit, hunk: first } = firstEdit(result);
  return { ...result, ...patch, edits: [{ ...edit, ...patch.edit, hunks: patch.hunks ?? [{ ...first, ...hunk }] }] };
};

test('an edit proves one declaration only when every line is inside it in the verified file', () => {
  const load = { path: 'src/lib.rs', digest: 'a'.repeat(64), name: 'load', line: 1, endLine: 3 };
  assert.deepEqual(editedSymbol(read(), id), load);
  const outer = { ...firstSymbol(read()), id: 'file', name: 'module', endLine: 9 };
  const nested = change({ symbols: [outer, ...read().symbols] });
  assert.deepEqual(editedSymbol(nested, id), load, 'the innermost declaration wins');
  const { hunk } = firstEdit(read());
  for (const [reason, result] of Object.entries({
    'moved or replaced text': change({}, { state: 'historical' }), 'repeated text': change({}, { state: 'ambiguous' }),
    'a deletion': change({}, { after: [] }), 'two declarations': change({ hunks: [hunk, { ...hunk, after: [{ startLine: 6, endLine: 6 }] }] }),
    'one unproven hunk': change({ hunks: [hunk, { ...hunk, state: 'unknown' }] }), 'lines outside every declaration': change({}, { after: [{ startLine: 4, endLine: 4 }] }),
    'no hunks': change({ hunks: [] }), 'another file': change({ edit: { filePath: 'src/old.rs' } }), 'an unverified file': change({ sourceDigest: null }),
    'an incomplete symbol list': change({ coverage: { ...read().coverage, symbols: 'partial' } }),
    'declarations on the same lines': change({ symbols: [firstSymbol(read()), { ...firstSymbol(read()), id: 'twin', name: 'twin' }] }),
  })) assert.equal(editedSymbol(result, id), undefined, reason);
  assert.equal(editedSymbol(read(), 'another-item'), undefined);
});

test('only the actor’s own latest edit of the file is read, through the panel’s own scope', async () => {
  const actorId = JSON.stringify(['thread', threadId]), calls: unknown[] = [];
  const unused = () => assert.fail('the bench only invokes operations');
  const client: FeatureClient = {
    subscriptionAvailability: unused, watch: unused, projectCollectionAvailability: unused, watchProjectCollection: unused,
    commandAvailability: unused, command: unused,
    threadPolicy: { availability: unused, read: unused, rebind: unused, recover: unused },
    availability: () => ({ available: true }),
    async invoke(_identity, operation, input, options) {
      calls.push([operation.localId, input, options.scope]);
      const value: unknown = read();
      assert.ok(Schema.is(operation.output)(value));
      return { ok: true, value };
    },
  };
  const bench = (files: object[], path = 'src/lib.rs') =>
    readSymbolBench(client, scope, decodeActor(resident(actorId, files)), path, new AbortController().signal);
  assert.equal((await bench([file(threadId, id, 'src/lib.rs')]))?.name, 'load');
  assert.deepEqual(calls, [['code-lineage', { filePath: 'src/lib.rs' }, scope]]);
  assert.equal(await bench([file(threadId, 'someone-else', 'src/lib.rs')]), undefined);
  calls.length = 0;
  const later = { ...file(threadId, 'later', 'src/other.rs'), at: '2026-12-02T00:00:00.000Z' };
  assert.equal(await bench([file(threadId, id, 'src/lib.rs'), later]), undefined);
  assert.equal(await bench([{ ...file(threadId, id, 'src/lib.rs'), status: 'failed' }]), undefined);
  assert.deepEqual(calls, [], 'no other work costs a read');
});
