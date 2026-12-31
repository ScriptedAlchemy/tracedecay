import assert from 'node:assert/strict';
import { PluginOperationJson } from '@t3tools/contracts';
import * as Schema from 'effect/Schema';
import { Analysis, CitedFiles } from '../../src/core/impact.ts';
import { ProjectCodeQueryResult } from '../../src/core/projectCode.ts';
import { Places, Survey } from '../../src/core/survey.ts';
import { QueryFailure } from '../../src/core/queryFailure.ts';
import { WorkerResult } from '../../src/lineage/definition.ts';

/** The reader answers `unknown`. Check the shape a test reads and keep the reply whole for its assertions. */
function reply<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) {
  const is = Schema.is(schema);
  return (value: unknown): S['Type'] => {
    assert.ok(is(value), JSON.stringify(value));
    return value;
  };
}

export const analysis = reply(Analysis);
export const readyAnalysis = reply(Analysis.members[1]);
export const citedFiles = reply(CitedFiles);
export const codeAnswer = reply(ProjectCodeQueryResult);
export const frame = reply(PluginOperationJson);
export const lineageProof = reply(WorkerResult);
export const failure = reply(QueryFailure);
export const places = reply(Places);
export const survey = reply(Survey);
