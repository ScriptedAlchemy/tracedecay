import * as Schema from 'effect/Schema';
import { AutomationRequest } from '../automation/control.ts';
import { LlamaCppBinding } from '../automation/llamaCpp.ts';
import { automationIntervalMs } from '../standaloneAutomation.ts';
import { decisionRequest } from '../standaloneDecisions.ts';
import { storedCredentialsRequest } from '../historyCredentials.ts';
import { standaloneHistoryRequest } from '../standaloneHistory.ts';
import { deadlineMs, defaultDeadlineMs } from './deadline.ts';
import { clientMethods } from './standaloneClient.ts';
import { SourceRangeQuery } from './sourceRange.ts';
import { hookProvider } from './providerHook.ts';

export interface Operation {
  readonly name: string;
  /** Null for the positional default operation. */
  readonly flag: string | null;
  readonly usage: string;
  readonly summary: string;
  readonly input: Schema.Top | null;
  readonly inputFrom: 'positional' | 'argument' | 'stdin' | 'none';
  /** Retired Rust routes this operation replaces. No alias accepts these names. */
  readonly replaces: readonly string[];
}

export interface Option {
  readonly name: string;
  readonly flag: string;
  readonly summary: string;
  readonly appliesTo: 'all' | readonly string[];
  readonly value: Schema.Top | null;
}

export const operations: readonly Operation[] = [
  {
    name: 'file-impact', flag: null, usage: '<checkout> <file> [symbol]', input: clientMethods.fileImpact.input, inputFrom: 'positional',
    summary: 'Read one file: its symbols, their direct callers, the tests that reach them and the saved decisions ' +
      'for the path. This is not node-depth impact; use --project-code with operation "impact" to walk callers ' +
      'of one symbol to a depth.',
    replaces: [],
  },
  {
    name: 'project-code', flag: '--project-code', usage: '<checkout> --project-code <json>', input: clientMethods.projectCode.input,
    inputFrom: 'argument',
    summary: 'Query the checkout\'s code graph through the native engine. Operation "impact" walks the callers of ' +
      'one symbol to a depth; operation "tests" lists the tests that reach one symbol.',
    replaces: ['tracedecay_impact', 'tracedecay_test_map'],
  },
  {
    name: 'source', flag: '--source', usage: '<checkout> --source <json>', input: clientMethods.source.input, inputFrom: 'argument',
    summary: 'Resolve one symbol by name, optionally narrowed by file and line, and return its current source text ' +
      'up to maxBytes. A file changed since indexing is reported stale without text.',
    replaces: ['tracedecay_find_exact_symbol', 'tracedecay_source_body'],
  },
  {
    name: 'source-range', flag: '--source-range', usage: '<checkout> --source-range <json>', input: SourceRangeQuery,
    inputFrom: 'argument',
    summary: 'Read an inclusive line range of one tracked or untracked, non-ignored file within a byte budget, ' +
      'with the line to continue from and a digest of the whole file.',
    replaces: [],
  },
  {
    name: 'survey', flag: '--survey', usage: '<checkout> --survey <json>', input: clientMethods.survey.input, inputFrom: 'argument',
    summary: 'List, search or locate checkout paths and report changes. Start at offset 0. ' +
      'To continue, copy next into the same request and omit locate.',
    replaces: [],
  },
  {
    name: 'decisions', flag: '--decisions', usage: '<checkout> --history <file> --decisions <json>',
    input: decisionRequest, inputFrom: 'argument',
    summary: 'Recall saved decisions by query, select this checkout\'s decisions for a file as context, record ' +
      'helpful, unhelpful or irrelevant feedback on a decision whose cited file is unchanged, or retract a decision. ' +
      'Every worktree of the repository shares the decisions; each reports whether its citation matches this checkout.',
    replaces: [],
  },
  {
    name: 'conversation', flag: '--conversation', usage: '<checkout> --history <file> --conversation < request.json',
    input: standaloneHistoryRequest, inputFrom: 'stdin',
    summary: 'Manage capture consent, record exchanges or evidence gaps, plan, publish, expand, recall, hand off, ' +
      'redact, export, import or erase history. Submit one JSON request on standard input.',
    replaces: [],
  },
  {
    name: 'hook', flag: '--hook', usage: '<checkout> --hook <provider> [--history <file>] < event.json',
    input: hookProvider, inputFrom: 'argument',
    summary: 'Observe one native event under an existing capture grant. Use an absolute --history path for a receipt ' +
      'or set TRACEDECAY_HOOK_HISTORY for native host delivery.',
    replaces: [],
  },
  {
    name: 'adopt-history', flag: '--adopt-history', usage: '<checkout> --history <file> --adopt-history',
    input: null, inputFrom: 'none',
    summary: 'Adopt decisions from an older path-keyed history into this repository\'s shared decision sequence.',
    replaces: [],
  },
  {
    name: 'stored-credentials', flag: '--stored-credentials', usage: '--history <file> --stored-credentials <json>',
    input: storedCredentialsRequest, inputFrom: 'argument',
    summary: 'Report which saved exchanges, summaries and decisions contain a recognizable credential, without ' +
      'printing it or changing the file. To replace the matches, pass operation "remove" with the scan value just reported.',
    replaces: [],
  },
  {
    name: 'automation', flag: '--automation',
    usage: '[<checkout> --history <file>] --automation <json> --automation-store <file> --automation-config <file> --automation-output <directory>',
    input: AutomationRequest, inputFrom: 'argument',
    summary: 'Inspect jobs and summaries or run a command. Supply a checkout and --history together for summaries. ' +
      'A tick runs once unless --automation-every-ms keeps it in the foreground.',
    replaces: [],
  },
  {
    name: 'mcp', flag: '--mcp', usage: '<checkout> --mcp [--history <file>]', input: null, inputFrom: 'none',
    summary: 'Serve source, project-code, file-impact and survey as MCP tools for this checkout over standard ' +
      'input and output. Add --history for read-only conversations and saved decisions.',
    replaces: [],
  },
  {
    name: 'dashboard', flag: '--dashboard', usage: '<checkout> --dashboard [--history <file>] [--dashboard-map <file>|off] [--dashboard-projects <file>]', input: null, inputFrom: 'none',
    summary: 'Open the optional @tracedecay/dashboard package on loopback for this checkout. ' +
      'Print its private URL. Supply --history to read and save decisions. The positions of buildings on the map are saved without it.',
    replaces: [],
  },
  {
    name: 'lsp', flag: '--lsp', usage: '<checkout> --lsp', input: null, inputFrom: 'none',
    summary: 'Serve definitions, references, hover and document and workspace symbols over LSP on standard input ' +
      'and output. Positions use UTF-16. Save changes before querying.',
    replaces: [],
  },
];

export const options: readonly Option[] = [
  {
    name: 'deadline-ms', flag: '--deadline-ms', appliesTo: ['file-impact', 'project-code', 'source', 'source-range', 'survey', 'automation', 'mcp', 'dashboard', 'lsp'], value: deadlineMs,
    summary: 'Cancel the command or individual server query, including opening and indexing, after this many milliseconds ' +
      `(1 to 600000, default ${defaultDeadlineMs}).`,
  },
  {
    name: 'automation-every-ms', flag: '--automation-every-ms', appliesTo: ['automation'], value: automationIntervalMs,
    summary: 'Repeat tick every 1000 to 60000 ms after each pass until interrupted. --deadline-ms bounds each provider request.',
  },
  {
    name: 'automation-provider', flag: '--automation-provider', appliesTo: ['automation'], value: LlamaCppBinding,
    summary: 'Bind llama.cpp:<port>:<model-alias> to a running server on 127.0.0.1. Must match settings.backend.',
  },
  {
    name: 'automation-store', flag: '--automation-store', appliesTo: ['automation'], value: Schema.NonEmptyString,
    summary: 'Private SQLite file for the automation lease, job ledger and summary queue.',
  },
  {
    name: 'automation-config', flag: '--automation-config', appliesTo: ['automation'], value: Schema.NonEmptyString,
    summary: 'Operator JSON configuration. A missing file disables automation.',
  },
  {
    name: 'automation-output', flag: '--automation-output', appliesTo: ['automation'], value: Schema.NonEmptyString,
    summary: 'Directory for generated job files.',
  },
  {
    name: 'history', flag: '--history', appliesTo: ['file-impact', 'decisions', 'conversation', 'hook', 'adopt-history', 'stored-credentials', 'automation', 'mcp', 'dashboard'],
    value: Schema.String.check(Schema.isNonEmpty()),
    summary: 'SQLite file, outside the checkout, that holds saved decisions, conversations and a copy of the dashboard map.',
  },
  {
    name: 'dashboard-map', flag: '--dashboard-map', appliesTo: ['dashboard'], value: Schema.NonEmptyString,
    summary: 'SQLite file, outside every checkout, that keeps buildings in place after a restart, or "off" to save none. ' +
      'Without this option it is dashboard-map.sqlite in your account\'s application state folder. It holds positions and digests only.',
  },
  {
    name: 'dashboard-projects', flag: '--dashboard-projects', appliesTo: ['dashboard'], value: Schema.NonEmptyString,
    summary: 'Operator JSON file listing additional checkouts for read-only dashboard access.',
  },
  {
    name: 'remember', flag: '--remember', appliesTo: ['file-impact'], value: Schema.String.check(Schema.isNonEmpty()),
    summary: 'Save this decision for the file after reading it again. Requires --history.',
  },
  { name: 'list-operations', flag: '--list-operations', appliesTo: [], value: null,
    summary: 'Print this registry as JSON and exit.' },
  { name: 'help', flag: '--help', appliesTo: [], value: null, summary: 'Print usage and exit.' },
];

const jsonSchema = (schema: Schema.Top | null) => {
  if (schema === null) return null;
  const document = Schema.toJsonSchemaDocument(schema, { onExcessProperty: 'error' });
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...document.schema,
    ...(Object.keys(document.definitions).length > 0 ? { $defs: document.definitions } : {}),
  };
};

export const describeOperations = () => ({
  format: 1 as const,
  operations: operations.map(({ name, flag, usage, summary, replaces, input }) => (
    { name, flag, usage, summary, replaces: [...replaces], inputSchema: jsonSchema(input) })),
  options: options.map(({ name, flag, summary, appliesTo, value }) => (
    { name, flag, summary, appliesTo: appliesTo === 'all' ? appliesTo : [...appliesTo], valueSchema: jsonSchema(value) })),
});

export const usageText = () => [
  'Usage: tracedecay <checkout> <operation> [options]',
  '       tracedecay [<checkout> --history <file>] --automation <json> [options]',
  '       tracedecay --help | --list-operations',
  '',
  'Operations:',
  ...operations.flatMap(({ usage, summary }) => [`  ${usage}`, `      ${summary}`]),
  '',
  'Options:',
  ...options.map(({ flag, value, summary }) => `  ${flag}${value === null ? '' : ' <value>'}  ${summary}`),
  '',
].join('\n');
