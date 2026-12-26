import type { TestContext } from '@rstest/core';
import type * as Context from 'effect/Context';
import type * as Effect from 'effect/Effect';
import type * as Layer from 'effect/Layer';

// The staged fixtures load the pinned host from T3_ROOT at runtime.
export type Program<A, E = unknown, R = unknown> = Effect.Effect<A, E, R>;
export type HostLayer = Layer.Layer<unknown, unknown, unknown>;
type Service<A> = Context.Key<unknown, A>;
type LayerModule = { layer: HostLayer };
export type Thread = { projectId: string; threadId: string };
export type Sink = { write(input: { events: object[] }): Program<void> };
export type Runtime = { catalog: { available: boolean }[] };
export type Delivery = { turn: { messageId: string }; budgetBytes: number; isCurrent: Program<boolean> };

export type Host = {
  run<A>(program: Program<A>, services?: HostLayer): Promise<A>;
  createProject: Program<void>;
  threadCreated(target: Thread): object;
  workspaceRoot: string;
  resources: readonly unknown[];
  infrastructure: HostLayer;
  disabled: HostLayer;
  Sink: { EventSinkV2: Service<Sink> };
  Runtime: {
    FeatureRuntime: Service<Runtime>;
    layerFromSelectionWithDomains(selection: object, load: () => Promise<object>): HostLayer;
  };
  Domain: LayerModule;
};

export type ContextHost = Host & {
  scope: Thread & { environmentId: string };
  save(revision: number, text: string): Program<unknown>;
  request(id: string, text?: string): Program<Delivery>;
  ContextCoordinator: Service<{
    deliver(delivery: Delivery, accepted: typeof import('effect/Effect').succeed, uncertain: () => string): Program<string>;
  }>;
  ContextDeliveryStore: Service<{
    query(scope: Thread, pluginId: string, options: object): Program<{
      items: { receipt: { messageId: string; status: string } }[];
    }>;
  }>;
};

export type OpenHost = (t: TestContext, projectId: string, packaged?: object) => Promise<Host>;
type Fact = {
  id: string;
  revision: number;
  status: string;
  content: string | null;
  supersededBy: string | null;
  verdict: { value: string } | null;
  retrievalCount: number;
};
type History = { event: string; content: string | null; reason: string | null; memoryAction?: string; actor: { retention?: string } };
export type Fault = { _tag: string; reason: string };
export type Knowledge = {
  mutate(input: object, actor: object): Program<Fact>;
  readFact(input: object): Program<{ fact: Fact; history: History[] }>;
  readSource(input: object): Program<{ text?: string }>;
  list(input: object): Program<{ facts: Fact[] }>;
  recall(input: object): Program<{ _tag: 'Attached'; composer: { records: { knowledge: { selections: unknown[] } }[] } } |
    { _tag: 'Skipped'; reason: string }>;
  search(input: object, threadId?: string): Program<{ facts: { state: string; matches: { fact: Fact }[] } }>;
  status(input: object): Program<{ curation: unknown }>;
  applyCuration(input: object): Program<unknown>;
  recordDelivery(input: object): Program<unknown>;
};
type Score = {
  id: string; scoreMillionths: number; rawCosine: number; holographic: number; decay: number;
  reinforcement: number; score: number; fts: number; tokenOverlap: number; coverage: number;
};
export type CurationFact = { id: string; protected: boolean };
export type ModelInput = {
  messages: { ref: string; text: string }[];
  cwd: string;
  modelSelection: unknown;
};
type TextGeneration = {
  supportsOperation: () => Program<boolean>;
  curateProjectMemory(input: { facts: CurationFact[] }): Program<{ decisions: unknown[] }>;
  generateConversationSummary(input: ModelInput): Program<{ statements: { text: string; citations: string[] }[] }>;
};
export type SummarySource = {
  kind: 'message' | 'summary' | 'turn_item';
  messageId?: string;
  summaryId?: string;
  itemId?: string;
  range?: { start: number; end: number; total: number };
};
type Statement = { text: string; citations: string[] };
type Summary = { id: string; sources: SummarySource[]; statements: Statement[] };
type Read = { state: 'available'; summary: Summary } | { state: 'stale' | 'unavailable'; reason: string };
type Hit = { id: string; kind: string; excerpt: string; sourceCount: number };
export type SummaryService = {
  list(target: Thread): Program<{ enabled: boolean; lastPass: { result: string; generated: number } | null; summaries: Extract<Read, { state: 'available' }>[] }>;
  describe(target: Thread & { summaryId: string }): Program<Read>;
  search(target: Thread & { query: string; limit?: number; cursor?: string | null }): Program<{ summaries: Hit[]; nextCursor: string | null }, Fault>;
  expand(target: Thread & { summaryId: string; maxChars?: number; offset?: number | null; textOffset?: number | null }): Program<{
    summary: Read;
    sources: { ref: SummarySource; result: { state: string; text?: string } }[];
    nextOffset: number | null;
    nextTextOffset: number | null;
  }, Fault>;
};

export type PriorModules = {
  'project/knowledge/ProjectKnowledge': LayerModule & { ProjectKnowledge: Service<Knowledge> };
  'project/knowledge/HolographicMemory': LayerModule & { HolographicMemory: Service<{ scoreCandidates(input: object): Program<Score[], Fault> }> };
  'project/knowledge/MemoryPolicy': { MemoryPolicy: Service<null | {
    duringActivation<A>(effect: Program<A, never, never>): Program<A, Fault, never>;
  }> };
  'project/knowledge/MemoryCuration': { layerRunner: HostLayer; MemoryCuration: Service<{ drainDue: Program<void> }> };
  'orchestration-v2/ThreadSearch': LayerModule;
  'serverSettings': { layerTest(options?: object): HostLayer };
  'textGeneration/TextGeneration': { TextGeneration: Service<TextGeneration> };
  'project/conversationSummaries/ConversationSummaries': LayerModule & {
    layerRuntime: HostLayer; ConversationSummaries: Service<SummaryService>;
  };
  'project/conversationSummaries/conversationSummarySchedule': {
    ConversationSummaryRuntime: Service<{
      summarizeThread(input: { threadId: string; runId: string }): Program<{ hasMore: boolean }>;
      forHandoff(input: object): Program<{ id: string; coveredItemIds: string[] }[]>;
    }>;
  };
};
export type LoadPrior = <K extends keyof PriorModules>(name: K) => Promise<PriorModules[K]>;
