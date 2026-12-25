import { PLUGIN_OPERATION_MAX_BYTES } from '@t3tools/contracts';
import {
  implementFeatureDomainCommand, type FeatureDomainDecisionInput, type FeatureDomainImplementation, type FeatureDomainPlan,
} from '@t3tools/plugin-api/feature-domain';
import { FeatureEvidence, FeatureEvidenceError } from '@t3tools/plugin-api/feature-evidence';
import {
  FeatureProjectStorage, FeatureProjectStorageError, type FeatureProjectStorageJson, type FeatureProjectStoragePage,
  type FeatureProjectStorageWrite,
} from '@t3tools/plugin-api/feature-project-storage';
import { FeatureInvocation, implementFeatureOperation } from '@t3tools/plugin-api/feature-server';
import { FeatureServiceInvocation } from '@t3tools/plugin-api/feature-services';
import * as Effect from 'effect/Effect';
import * as Option from 'effect/Option';
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import { codeAnalysis } from '../citation.ts';
import { citationSource, type Decision } from '../core/impact.ts';
import { scan } from '../decisionSearch.ts';
import { decisions } from '../impact.ts';
import { readMessage } from '../messageRecord.ts';
import { decisionCandidates, queryTokens } from '../recall/rank.ts';
import { activeWorkspace, sameScope } from '../workspaceScope.ts';
import {
  editFact, FactRecord, factsCollection, factsDomain, forgetFact, MemoryItem, rateFact, restoreFact, saveFact, searchMemory,
  SettingsRecord, settingsKey, supersedeFact, SupersededRecord, setRecall, VoteRecord,
} from './definition.ts';

const collectionId = factsCollection.localId;
const factKey = (id: string) => 'fact/' + id;
// A forgotten ID stays taken. A late edit under it can never bring the fact back.
const forgottenKey = (id: string) => 'forgotten/' + id;
const supersededKey = (id: string) => 'superseded/' + id;
const voteKey = (id: string, threadId: string) => `vote/${id}/${threadId}`;
export const factSourceId = (id: string) => 'facts/' + id;

export const factsStorage = {
  // T3 fails a whole page if this schema rejects one record. The reader decodes each record it uses.
  declaration: factsCollection, schema: Schema.Json, migrations: [],
};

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
  // T3 gives an agent's command neither stored records nor file access, so none of these reads before it writes.
  commands: [
    implementFeatureDomainCommand(saveFact, input => {
      const id = newId(input);
      return plan('save', input.command, { id }, [put(factKey(id), record(input))]);
    }),
    implementFeatureDomainCommand(editFact, input => {
      const { id } = input.command;
      return plan('edit', input.command, { id }, [put(factKey(id), record(input))]);
    }),
    implementFeatureDomainCommand(supersedeFact, input => {
      const id = newId(input);
      return plan('supersede', input.command, { id },
        [put(factKey(id), record(input)), put(supersededKey(input.command.id), { by: id })]);
    }),
    implementFeatureDomainCommand(forgetFact, ({ command }) => plan('forget', command, { id: command.id },
      [remove(factKey(command.id)), remove(supersededKey(command.id)), put(forgottenKey(command.id), {})],
      // Receipts hold a digest of the command and no text. Recalled context holds the statement itself.
      [{ type: 'context-source.erase', sourceId: factSourceId(command.id) }])),
    implementFeatureDomainCommand(restoreFact, ({ command }) =>
      plan('restore', command, { id: command.id }, [remove(supersededKey(command.id))])),
    implementFeatureDomainCommand(rateFact, ({ command: { id, revision, verdict, ...command }, snapshot }) =>
      plan('rate', command, { id }, [put(voteKey(id, snapshot.scope.threadId), { revision, verdict })])),
    implementFeatureDomainCommand(setRecall, ({ command }) =>
      plan('set-recall', command, { recall: command.recall }, [put(settingsKey, { recall: command.recall })])),
  ],
};

export type Fact = typeof FactRecord.Type & {
  readonly id: string; readonly supersededBy: string | null;
  readonly feedback: { helpful: number; unhelpful: number; irrelevant: number };
};
const decodeFact = Schema.decodeUnknownOption(FactRecord);
const decodeSuperseded = Schema.decodeUnknownOption(SupersededRecord);
const decodeVote = Schema.decodeUnknownOption(VoteRecord);
const decodeSettings = Schema.decodeUnknownOption(SettingsRecord);
const maxPages = 256;

/** Automatic recall is off until someone turns it on, and stays off if the record cannot be read. */
export const readRecallSetting = Effect.fn('TraceDecay.readRecallSetting')(function* () {
  const { record } = yield* (yield* FeatureProjectStorage).read(collectionId, settingsKey);
  return Option.exists(decodeSettings(record?.value), ({ recall }) => recall);
});

/** Every fact at one collection revision, newest first. T3 refuses a page from any other revision. */
export const loadFacts = Effect.fn('TraceDecay.loadFacts')(function* () {
  const storage = yield* FeatureProjectStorage;
  const records = new Map<string, unknown>();
  let cursor: FeatureProjectStoragePage['nextCursor'];
  let revision = 0;
  let complete = false;
  for (let pages = 0; pages < maxPages && !complete; pages++) {
    const page: FeatureProjectStoragePage = yield* storage.list(collectionId, { limit: 64, ...(cursor && { cursor }) });
    revision = page.revision;
    for (const { key, value } of page.records) records.set(key, value);
    cursor = page.nextCursor;
    complete = page.complete;
    if (!complete && !cursor) return yield* new FeatureProjectStorageError({ reason: 'invalid-record' });
  }
  // Keys sort facts before what was forgotten. A list cut short cannot say which facts still stand.
  if (!complete) return yield* new FeatureProjectStorageError({ reason: 'unavailable' });

  let unreadable = 0;
  const votes = new Map<string, (typeof VoteRecord.Type)[]>();
  for (const [key, value] of records) {
    if (!key.startsWith('vote/')) continue;
    const vote = decodeVote(value);
    if (Option.isNone(vote)) { unreadable++; continue; }
    const id = key.split('/', 2)[1]!;
    votes.set(id, [...votes.get(id) ?? [], vote.value]);
  }
  const items: Fact[] = [];
  for (const [key, value] of records) {
    if (!key.startsWith('fact/')) continue;
    const id = key.slice('fact/'.length);
    if (records.has(forgottenKey(id))) continue;
    const fact = decodeFact(value);
    const superseded = records.has(supersededKey(id)) ? decodeSuperseded(records.get(supersededKey(id))) : undefined;
    // An unreadable link still means superseded. Leave the fact out instead of recalling it.
    if (Option.isNone(fact) || (superseded && Option.isNone(superseded))) { unreadable++; continue; }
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
const maxCheckedFiles = 8;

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
  const analysis = codeAnalysis(queryProjectWorker);
  yield* Effect.forEach([...paths].slice(0, maxCheckedFiles), Effect.fn('TraceDecay.checkCitedFile')(function* ([path, cited]) {
    const current = yield* analysis.read({ path });
    for (const citation of cited)
      states.set(JSON.stringify(citation), citationSource(citation, current.state === 'ready' ? current : null));
  // A cold index must not cost the caller the facts themselves. T3 ends a tool read after 10 seconds.
  }), { discard: true }).pipe(Effect.timeoutOption('5 seconds'));
  return (citation: Stored): State => states.get(JSON.stringify(citation)) ?? 'unchecked';
});

export const memorySearch = implementFeatureOperation(searchMemory, Effect.fn('TraceDecay.memorySearch')(
  function* ({ query, id, superseded = false, offset = 0, limit = 8 }) {
    const { scope } = yield* FeatureInvocation;
    const service = yield* FeatureServiceInvocation;
    const evidence = yield* FeatureEvidence;
    const before = yield* evidence.readWorkspace;
    if (service.scope.type !== 'thread' || !sameScope(scope, service.scope) || !activeWorkspace(before, scope))
      return yield* new FeatureEvidenceError({ reason: 'invalid-scope' });

    const memory = yield* loadFacts();
    const decided = yield* scan(undefined, undefined);
    const known = memory.items.filter(fact => id === undefined ? superseded || !fact.supersededBy : fact.id === id);
    const all = [
      ...known.map(fact => ({ note: fact.statement, path: fact.tags.join(' '), authoredAt: fact.savedAt, fact })),
      ...(id === undefined ? decided.items : []).map(decision => ({ ...decision, fact: undefined })),
    ].sort((a, b) => Date.parse(b.authoredAt) - Date.parse(a.authoredAt));
    const matches = query === undefined ? all : decisionCandidates(queryTokens(query), all)
      ?.sort((a, b) => b.candidate.fts - a.candidate.fts).map(({ decision }) => decision);
    if (!matches) return yield* new FeatureProjectStorageError({ reason: 'invalid-record' });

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
        memoryRevision: memory.revision, recall: memory.recall, unreadable: memory.unreadable,
        coverage: decided.complete && !memory.unreadable ? 'complete' as const : 'partial' as const,
        next: end < matches.length ? end : null, items,
      };
    };
    while (items.length > 1 && bytes(answer()) > PLUGIN_OPERATION_MAX_BYTES) items.pop();

    // Checking citations takes time. Never return a fact that was forgotten, or a decision retracted, meanwhile.
    const storage = yield* FeatureProjectStorage;
    const [facts, saved] = [yield* storage.read(collectionId, settingsKey), yield* storage.list(decisions.localId, { limit: 1 })];
    if (facts.revision !== memory.revision || saved.revision !== decided.revision)
      return yield* new FeatureProjectStorageError({ reason: 'conflict' });
    if (!activeWorkspace(yield* evidence.readWorkspace, scope, before)) return yield* new FeatureEvidenceError({ reason: 'stale' });
    return answer();
  },
));
