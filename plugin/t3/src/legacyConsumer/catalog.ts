/**
 * Fork RPC methods and MCP tools for project intelligence, and how each one is
 * served by this plugin. `exact` returns the fork result shape. `adopted`
 * returns the reviewed adoption record under the fork identities, because the
 * fork envelope carries fields adoption does not preserve. Everything else is
 * refused before any host call.
 */
export type LegacyRoute =
  | 'code-query' | 'fact-list' | 'fact-read' | 'summary-list' | 'summary-describe' | 'summary-expand';

export type LegacyMapping =
  | { readonly kind: 'exact' | 'adopted'; readonly route: LegacyRoute }
  | { readonly kind: 'unsupported'; readonly reason: string }
  | { readonly kind: 'legacy-writer' };

const exact = (route: LegacyRoute) => ({ kind: 'exact', route }) as const;
const adopted = (route: LegacyRoute) => ({ kind: 'adopted', route }) as const;
const unsupported = (reason: string) => ({ kind: 'unsupported', reason }) as const;
const writer = { kind: 'legacy-writer' } as const;

const noRecall = unsupported('Adopted facts are excluded from recall; decision search ranks different identities.');
const noText = unsupported('Adoption does not carry generated summary statements or model selection.');
const checkpoints = unsupported('File history reads the host checkpoint index, not a TraceDecay store.');
const noSource = unsupported('Message sources are host records; read them through the host thread APIs.');
const noDelivery = unsupported('Prepared context and delivery receipts are recorded by the composer; no adopted equivalent.');
const noStatus = unsupported('Fork learning and source coverage status has no adopted equivalent.');

/** RPC method names from the fork WS_METHODS table and the matching MCP tools. */
export const legacyCatalog: Readonly<Record<string, LegacyMapping>> = Object.freeze({
  'projectCode.query': exact('code-query'),
  't3_project_code_query': exact('code-query'),
  'projectCode.fileHistory': checkpoints,
  't3_project_file_history': checkpoints,
  'projectCode.subscribeIndex': unsupported('Index publication events are not exposed to plugin readers.'),

  'projectKnowledge.list': adopted('fact-list'),
  't3_knowledge_list': adopted('fact-list'),
  'projectKnowledge.readFact': adopted('fact-read'),
  't3_knowledge_read_fact': adopted('fact-read'),
  'projectKnowledge.search': noRecall,
  't3_knowledge_search': noRecall,
  'projectKnowledge.readSource': noSource,
  't3_knowledge_read_source': noSource,
  'projectKnowledge.prepareContext': noDelivery,
  't3_knowledge_prepare_context': noDelivery,
  'projectKnowledge.readDeliveries': noDelivery,
  'projectKnowledge.status': noStatus,
  't3_knowledge_status': noStatus,
  'projectKnowledge.mutate': writer,
  't3_knowledge_mutate': writer,

  'conversationSummaries.list': adopted('summary-list'),
  't3_conversation_summary_list': adopted('summary-list'),
  'conversationSummaries.describe': adopted('summary-describe'),
  't3_conversation_summary_describe': adopted('summary-describe'),
  'conversationSummaries.expand': adopted('summary-expand'),
  't3_conversation_summary_expand': adopted('summary-expand'),
  't3_conversation_summary_search': noText,
});

export function legacyMapping(name: string): LegacyMapping {
  return Object.hasOwn(legacyCatalog, name)
    ? legacyCatalog[name]!
    : unsupported('Not a fork project-intelligence caller.');
}
