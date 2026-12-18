import * as Schema from 'effect/Schema';
import type { SummaryWork } from './hostedDefinition.ts';

export type RunWork = typeof SummaryWork.Type;
type Tool = Exclude<keyof RunWork, 'withheld'>;
type Withheld = keyof NonNullable<RunWork['withheld']>;

const tools: Readonly<Record<string, Tool>> = {
  command_execution: 'commands', file_change: 'edits', file_search: 'fileSearches',
  web_search: 'webSearches', dynamic_tool: 'otherTools',
};
const withheld: Readonly<Record<string, Withheld>> = { reasoning: 'reasoning', todo_list: 'taskLists' };

// T3 stores these fields ahead of an item's body, so a bounded prefix establishes them
// without reading a command, patch, result or reasoning text. A nested item, a collapsed
// range and a tool that was declined or stopped all fail this decode.
const header = Schema.Struct({
  type: Schema.String, id: Schema.String, threadId: Schema.String, runId: Schema.String,
  parentItemId: Schema.Null, status: Schema.Literals(['completed', 'failed']),
  deferredWork: Schema.optionalKey(Schema.Never), toolNonExecutionKind: Schema.optionalKey(Schema.Never),
});
const isHeader = Schema.is(header);

/**
 * Counts the items of one completed run that a summary cannot cite. The result is null as
 * soon as one of them falls outside the kinds a handoff may describe by count alone.
 */
export function workLedger(run: { readonly id: string; readonly threadId: string }) {
  const work: { -readonly [Kind in Tool]?: { completed?: number; failed?: number } } = {};
  const hidden: { -readonly [Kind in Withheld]?: number } = {};
  let supported = true;
  const refuse = () => { supported = false; };
  return {
    refuse,
    /** A provider's commentary between tool calls. The caller has verified its provenance. */
    progress: () => { hidden.progressMessages = (hidden.progressMessages ?? 0) + 1; },
    /** Returns false for the host's own checkpoint record, which is not part of the exchange. */
    item(value: unknown, id: string) {
      if (!isHeader(value) || value.id !== id || value.runId !== run.id || value.threadId !== run.threadId) {
        refuse();
        return true;
      }
      if (value.type === 'checkpoint' && value.status === 'completed') return false;
      const tool = tools[value.type];
      const kind = withheld[value.type];
      if (tool !== undefined) {
        const counts = work[tool] ??= {};
        counts[value.status] = (counts[value.status] ?? 0) + 1;
      } else if (kind !== undefined && value.status === 'completed') {
        hidden[kind] = (hidden[kind] ?? 0) + 1;
      } else refuse();
      return true;
    },
    result: (): RunWork | null =>
      supported ? { ...work, ...(Object.keys(hidden).length > 0 && { withheld: hidden }) } : null,
  };
}
