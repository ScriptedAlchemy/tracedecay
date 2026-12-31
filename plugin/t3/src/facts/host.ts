import { PLUGIN_OPERATION_MAX_BYTES } from '@t3tools/contracts';
import {
  implementFeatureDomainCommand, type FeatureDomainCommandDefinition, type FeatureDomainDecisionInput,
  type FeatureDomainImplementation, type FeatureDomainPlan,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageError, type FeatureProjectStorageJson, type FeatureProjectStorageScanPage,
  type FeatureProjectStorageWrite,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { checkCitedFiles } from '../citation.ts';
import { maxCitedFiles, type Decision } from '../core/impact.ts';
import { scan } from '../decisionSearch.ts';
import { decisions } from '../impact.ts';
import { readMessage } from '../messageRecord.ts';
import { decisionCandidates, indexTerms, wordTerms } from '../recall/rank.ts';
import { activeWorkspace, sameScope, selectableWorkspace } from '../workspaceScope.ts';
import {
  editFact, FactId, FactRecord, type FactRefusal, factsCollection, factsDomain, forgetFact, ForgottenRecord, MemoryItem, rateFact, restoreFact, saveFact, searchMemory,
  SettingsRecord, settingsKey, supersedeFact, SupersededRecord, setRecall, VoteRecord,
} from './definition.ts';

const collectionId = factsCollection.localId;
const factKey = (id: string) => 'fact/' + id;
// What is left of a forgotten fact, so that a late change can say why it was refused.
const forgottenKey = (id: string) => 'forgotten/' + id;
const supersededKey = (id: string) => 'superseded/' + id;
const voteKey = (id: string, threadId: string) => `vote/${id}/${threadId}`;
export const factSourceId = (id: string) => 'facts/' + id;

export const factsStorage = {
  declaration: factsCollection,
  schema: Schema.Union([FactRecord, SupersededRecord, VoteRecord, SettingsRecord, ForgottenRecord]),
  migrations: [],
};

const decodeFact = Schema.decodeUnknownOption(FactRecord);
const decodeSuperseded = Schema.decodeUnknownOption(SupersededRecord);
const validId = Schema.is(FactId);

type Changes = FeatureProjectStorageWrite['changes'];
const put = (key: string, value: FeatureProjectStorageJson) => ({ type: 'put', key, value } as const);
const remove = (key: string) => ({ type: 'delete', key } as const);
/** Every change names the revision its author read, so a repeat under another command ID conflicts instead of saving twice. */
function plan<Value extends object>(
  mutationId: string, { memoryRevision }: { readonly memoryRevision: number }, value: Value, changes: Changes,
  intents: FeatureDomainPlan['intents'] = [],
): Result.Result<FeatureDomainPlan, never> {
  return Result.succeed({
    state: {}, events: [], jobs: [], intents, result: { ...value, memoryRevision: memoryRevision + 1 },
    projectWrites: [{ collectionId, mutationId, expectedRevision: memoryRevision, changes }],
  });
}
type Refusal = typeof FactRefusal.Type;
/** Why the fact named by a change cannot take it, from the records that `factReads` asked for. */
function refusal(
  { id }: { readonly id: string }, records: FeatureDomainDecisionInput['records'], accepts: 'current' | 'superseded' | 'any',
): Refusal | undefined {
  if (!records) return { reason: 'unsupported-host', message: 'This T3 version cannot look up a fact before changing it. Nothing was changed. Update T3.' };
  const [fact, superseded, forgotten] = records.map(({ record }) => record);
  if (forgotten) return { reason: 'forgotten', message: `Fact ${id} was forgotten. Nothing was changed, and it cannot be brought back.` };
  if (!fact) return { reason: 'no-such-fact', message: `No such fact: ${id}. Nothing was changed. Search by words to find the ID.` };
  if (superseded && accepts === 'current') {
    const by = Option.match(decodeSuperseded(superseded.value), { onNone: () => '', onSome: link => ' by ' + link.by });
    return { reason: 'superseded', message: `Fact ${id} was superseded${by}. Nothing was changed. Search for a current fact, or restore this one first.` };
  }
  if (!superseded && accepts === 'superseded')
    return { reason: 'not-superseded', message: `Fact ${id} is not superseded, so there is nothing to restore. Nothing was changed.` };
  return undefined;
}
const factReads = ({ id }: { readonly id: string }) =>
  [factKey(id), supersededKey(id), forgottenKey(id)].map(key => ({ collectionId, key }));
/** A change to one stored fact. T3 decides it again if the collection moves before the commit. */
const changeFact = <Input extends { readonly id: string }, Output>(
  definition: FeatureDomainCommandDefinition<Input, Output, Refusal>, accepts: 'current' | 'superseded' | 'any',
  decide: (input: FeatureDomainDecisionInput<Input>) => Result.Result<FeatureDomainPlan, Refusal>,
) => implementFeatureDomainCommand(definition, input => {
  const refused = refusal(input.command, input.records, accepts);
  return refused ? Result.fail(refused) : decide(input);
}, { reads: factReads });
const newId = ({ allocatedIds }: FeatureDomainDecisionInput) => allocatedIds[0]!.slice(-20);
function record({ command, snapshot, logicalTime }: FeatureDomainDecisionInput<typeof saveFact.input.Type>) {
  const { threadId } = snapshot.scope;
  return {
    kind: command.kind, statement: command.statement, tags: command.tags ?? [],
    citations: (command.citations ?? []).map(citation => citation.type === 'message'
      ? { ...citation, threadId: citation.threadId ?? threadId } : citation),
    revision: command.memoryRevision + 1, threadId, savedAt: logicalTime,
  } satisfies typeof FactRecord.Type;
}

export const facts: FeatureDomainImplementation = {
  declaration: factsDomain, state: Schema.Struct({}), initialState: {}, events: [], tasks: [],
  commands: [
    implementFeatureDomainCommand(saveFact, input => {
      const id = newId(input);
      return plan('save', input.command, { id }, [put(factKey(id), record(input))]);
    }),
    changeFact(editFact, 'current', input => {
      const { id } = input.command;
      return plan('edit', input.command, { id }, [put(factKey(id), record(input))]);
    }),
    changeFact(supersedeFact, 'current', input => {
      const id = newId(input);
      return plan('supersede', input.command, { id },
        [put(factKey(id), record(input)), put(supersededKey(input.command.id), { by: id })]);
    }),
    // Superseded text stays readable until it is forgotten, so forgetting has to reach it.
    changeFact(forgetFact, 'any', ({ command }) => plan('forget', command, { id: command.id },
      [remove(factKey(command.id)), remove(supersededKey(command.id)), put(forgottenKey(command.id), {})],
      // Receipts hold a digest of the command and no text. Recalled context holds the statement itself.
      [{ type: 'context-source.erase', sourceId: factSourceId(command.id) }])),
    changeFact(restoreFact, 'superseded', ({ command }) =>
      plan('restore', command, { id: command.id }, [remove(supersededKey(command.id))])),
    changeFact(rateFact, 'current', ({ command: { id, revision, verdict, ...command }, snapshot, records }) =>
      Option.exists(decodeFact(records?.[0]?.record?.value), fact => fact.revision === revision)
        ? plan('rate', command, { id }, [put(voteKey(id, snapshot.scope.threadId), { revision, verdict })])
        : Result.fail({ reason: 'fact-changed', message: `Fact ${id} is not at revision ${revision}. Nothing was changed. Read it again before rating it.` })),
    implementFeatureDomainCommand(setRecall, ({ command }) =>
      plan('set-recall', command, { recall: command.recall }, [put(settingsKey, { recall: command.recall })])),
  ],
};

export type Fact = typeof FactRecord.Type & {
  readonly id: string; readonly supersededBy: string | null;
  readonly feedback: { helpful: number; unhelpful: number; irrelevant: number };
};
export const canRecall = (fact: Fact) => !fact.supersededBy && fact.feedback.unhelpful <= fact.feedback.helpful;
const decodeVote = Schema.decodeUnknownOption(VoteRecord);
const decodeSettings = Schema.decodeUnknownOption(SettingsRecord);
const decodeForgotten = Schema.decodeUnknownOption(ForgottenRecord);
const maxPages = 256;

/** Automatic recall is off until someone turns it on, and stays off if the record cannot be read. */
export const readFactSettings = Effect.fn('TraceDecay.readFactSettings')(function* () {
  const { revision, entries } = yield* (yield* FeatureProjectStorage).scan(collectionId, { prefix: settingsKey, limit: 1 });
  const entry = entries[0];
  const recall = entry?.type === 'record' && entry.key === settingsKey &&
    entry.schemaVersion === factsCollection.schemaVersion && Option.exists(decodeSettings(entry.value), settings => settings.recall);
  return { revision, recall };
});
export const readRecallSetting = () => Effect.map(readFactSettings(), ({ recall }) => recall);

/** Every fact at one collection revision, newest first. T3 refuses a page from any other revision. */
export const loadFacts = Effect.fn('TraceDecay.loadFacts')(function* () {
  const storage = yield* FeatureProjectStorage;
  const records = new Map<string, unknown>();
  let cursor: FeatureProjectStorageScanPage['nextCursor'];
  let revision = 0;
  let complete = false;
  let unreadable = 0;
  for (let pages = 0; pages < maxPages && !complete; pages++) {
    const page: FeatureProjectStorageScanPage = yield* storage.scan(collectionId, { limit: 64, ...(cursor && { cursor }) });
    revision = page.revision;
    for (const entry of page.entries) {
      // Keep the key even when T3 cannot read the row. A broken supersession still withholds its fact.
      if (entry.type === 'record' && entry.schemaVersion === factsCollection.schemaVersion) records.set(entry.key, entry.value);
      else { records.set(entry.key, undefined); unreadable++; }
    }
    cursor = page.nextCursor;
    complete = page.complete;
    if (!complete && !cursor) return yield* new FeatureProjectStorageError({ reason: 'invalid-record' });
  }
  // Keys sort facts before the links that supersede them. A list cut short cannot say which facts still stand.
  if (!complete) return yield* new FeatureProjectStorageError({ reason: 'unavailable' });

  const votes = new Map<string, (typeof VoteRecord.Type)[]>();
  for (const [key, value] of records) {
    if (value === undefined) continue; // Already counted by the scan.
    const [kind, id, ...rest] = key.split('/');
    const factId = validId(id);
    if (kind === 'vote' && factId && rest.join('/').trim()) {
      const vote = decodeVote(value);
      if (Option.isSome(vote) && vote.value.revision <= revision) {
        votes.set(id, [...votes.get(id) ?? [], vote.value]);
        continue;
      }
    } else if (
      (key === settingsKey && Option.isSome(decodeSettings(value))) ||
      (kind === 'superseded' && factId && !rest.length && Option.isSome(decodeSuperseded(value))) ||
      (kind === 'forgotten' && factId && !rest.length && Option.isSome(decodeForgotten(value))) ||
      (kind === 'fact' && factId && !rest.length && Option.exists(decodeFact(value), fact => fact.revision <= revision))
    ) continue;
    records.set(key, undefined);
    unreadable++;
  }
  const items: Fact[] = [];
  for (const [key, value] of records) {
    if (!key.startsWith('fact/')) continue;
    const id = key.slice('fact/'.length);
    const fact = decodeFact(value);
    const superseded = records.has(supersededKey(id)) ? decodeSuperseded(records.get(supersededKey(id))) : undefined;
    if (Option.isNone(fact) || (superseded && Option.isNone(superseded))) continue;
    const feedback = { helpful: 0, unhelpful: 0, irrelevant: 0 };
    // A vote judged the text it was given for. An edit starts over.
    for (const vote of votes.get(id) ?? []) if (vote.revision === fact.value.revision) feedback[vote.verdict]++;
    items.push({ ...fact.value, id, feedback, supersededBy: superseded ? superseded.value.by : null });
  }
  items.sort((a, b) => b.revision - a.revision);
  return { revision, items, unreadable,
    recall: Option.exists(decodeSettings(records.get(settingsKey)), ({ recall }) => recall) };
});

type Item = typeof MemoryItem.Type;
type Stored = Fact['citations'][number];
type State = Item['citations'][number]['state'];
export const excerptCharacters = 600;

const fileOf = ({ path, worktree, digest }: Pick<Decision, 'path' | 'worktree' | 'digest'>) =>
  ({ type: 'file', path, worktree, digest } as const);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
export function excerpt(text: string, limit = excerptCharacters) {
  return text.length <= limit ? { text, truncated: false } : { text: text.slice(0, limit).replace(/[\ud800-\udbff]$/, ''), truncated: true };
}

/** The state of each distinct citation. A message can only be read from its own thread. */
const checkCitations = Effect.fn('TraceDecay.checkCitations')(function* (citations: readonly Stored[]) {
  const { scope, queryProjectWorker } = yield* FeatureInvocation;
  const evidence = yield* FeatureEvidence;
  const states = new Map<string, State>();
  const paths = new Map<string, Extract<Stored, { type: 'file' }>[]>();
  for (const citation of citations) {
    if (citation.type === 'file') paths.set(citation.path, [...paths.get(citation.path) ?? [], citation]);
    else states.set(JSON.stringify(citation), yield* citation.threadId !== scope.threadId
      ? Effect.succeed('other-thread' as const)
      : evidence.readWorkspace.pipe(
        Effect.flatMap(({ revision }) => readMessage(citation.messageId, revision)),
        // The calling turn is still being written, so its evidence revision keeps moving.
        Effect.retry({ times: 3, while: error => 'reason' in error && error.reason === 'stale' }),
        Effect.map(message => !message ? 'unavailable' as const : message.text.includes(citation.quote) ? 'matching' as const : 'changed' as const),
        Effect.orElseSucceed(() => 'unavailable' as const)));
  }
  const checked = [...paths].slice(0, maxCitedFiles);
  if (checked.length) {
    // The reader ends a slow check itself. If this wait ends first, T3 stops the reader and the next question starts cold.
    // The wait still ends, because a check can queue behind another question and T3 ends a tool read after 10 seconds.
    const check = yield* selectableWorkspace(evidence).pipe(
      Effect.flatMap(workspace => checkCitedFiles(queryProjectWorker, workspace, checked.flatMap(([, cited]) => cited))),
      Effect.timeoutOption('5 seconds'), Effect.map(Option.getOrNull), Effect.orElseSucceed(() => null),
    );
    if (check) for (const [, cited] of checked) for (const citation of cited) states.set(JSON.stringify(citation), check(citation));
  }
  return (citation: Stored): State => states.get(JSON.stringify(citation)) ?? 'unchecked';
});

export const memorySearch = implementFeatureOperation(searchMemory, Effect.fn('TraceDecay.memorySearch')(
  function* ({ query, id, superseded = false, cursor, limit = 8 }) {
    const { scope } = yield* FeatureInvocation;
    const service = yield* FeatureServiceInvocation;
    const evidence = yield* FeatureEvidence;
    const before = yield* evidence.readWorkspace;
    if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !activeWorkspace(before, scope))
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });

    const memory = yield* loadFacts();
    if (cursor && cursor.memoryRevision !== memory.revision) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    const decided = yield* scan(undefined, undefined, true);
    if (cursor && cursor.decisionRevision !== decided.revision) return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    const known = memory.items.filter(fact => id === undefined ? superseded || !fact.supersededBy : fact.id === id);
    const all = [
      ...known.map(fact => ({ note: fact.statement, path: fact.tags.join(' '), authoredAt: fact.savedAt, fact })),
      ...(id === undefined ? decided.items : []).map(decision => ({ ...decision, fact: undefined })),
    ].sort((a, b) => Date.parse(b.authoredAt) - Date.parse(a.authoredAt));
    const matches = query === undefined ? all : decisionCandidates([...new Set(wordTerms(query))], all, indexTerms)
      ?.sort((a, b) => b.candidate.fts - a.candidate.fts).map(({ decision }) => decision);
    if (!matches) return yield* new FeatureProjectStorageError({ reason: 'invalid-record' });

    const offset = cursor?.offset ?? 0;
    const page = matches.slice(offset, offset + limit);
    const stateOf = yield* checkCitations(page.flatMap((match): readonly Stored[] =>
      match.fact ? match.fact.citations : [fileOf(match)]));
    const items = page.map((match): Item => {
      if (match.fact) {
        const { statement, citations, ...fact } = match.fact;
        return { type: 'fact', ...fact, ...excerpt(statement, id === undefined ? excerptCharacters : Infinity),
          citations: citations.map(citation => ({ ...citation, state: stateOf(citation) })) };
      }
      const { note, revision, threadId, authoredAt } = match;
      const citation = fileOf(match);
      return { type: 'decision', text: note, truncated: false, revision, threadId, savedAt: authoredAt,
        citations: [{ ...citation, state: stateOf(citation) }] };
    });
    const answer = () => {
      const end = offset + items.length;
      return {
        memoryRevision: memory.revision, recall: memory.recall, unreadable: memory.unreadable + decided.unreadable,
        coverage: decided.complete && !memory.unreadable && !decided.unreadable ? 'complete' as const : 'partial' as const,
        next: end < matches.length ? { offset: end, memoryRevision: memory.revision, decisionRevision: decided.revision } : null, items,
        decisionRevision: decided.revision,
      };
    };
    while (items.length > 1 && bytes(answer()) > PLUGIN_OPERATION_MAX_BYTES) items.pop();

    // Checking citations takes time. Never return a fact that was forgotten, or a decision retracted, meanwhile.
    const storage = yield* FeatureProjectStorage;
    const facts = yield* readFactSettings();
    const saved = yield* storage.scan(decisions.localId, { limit: 1 });
    if (facts.revision !== memory.revision || saved.revision !== decided.revision)
      return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    if (!activeWorkspace(yield* evidence.readWorkspace, scope, before)) return yield* new FeatureEvidenceError({ reason: 'stale' });
    return answer();
  },
));
