import * as Schema from 'effect/Schema';
import { SourceLookupQuery, SourceLookupResult } from './codeSource.ts';
import { deadlineMs } from './deadline.ts';
import { ImpactQuery, ImpactResult, RememberInput } from './impact.ts';
import { ProjectCodeQuery, ProjectCodeQueryResult } from './projectCode.ts';
import { StandaloneSurvey, standaloneSurveyInput } from './survey.ts';

export const ClientOptions = Schema.Struct({
  root: Schema.NonEmptyString,
  history: Schema.optionalKey(Schema.NonEmptyString),
  deadlineMs: Schema.optionalKey(deadlineMs),
});

export const clientMethods = {
  source: { input: SourceLookupQuery, result: SourceLookupResult },
  projectCode: { input: ProjectCodeQuery, result: ProjectCodeQueryResult },
  survey: { input: standaloneSurveyInput, result: StandaloneSurvey },
  fileImpact: { input: ImpactQuery, result: ImpactResult },
  remember: { input: RememberInput, result: Schema.Struct({
    ...ImpactResult.fields, credentialsRedacted: Schema.optionalKey(Schema.Literal(true)),
  }) },
} as const;
