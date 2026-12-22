import { createHash } from 'node:crypto';

/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Block} Block */
/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Operation} Operation */

/** Drawing stops, and the room says why it is empty. */
export class TooLarge extends Error {}

/**
 * The blocks, operations and exits of one definition. Every language adapter
 * draws through these, so a branch or an unknown means the same in all of them.
 * `site` turns the adapter's own syntax into source text and lines.
 * `maxOperations` bounds one body for an adapter that needs it.
 */
export function flowGraph(definition, site, classify, maxOperations = Infinity) {
  const blocks = definition.blocks;
  const limitations = new Set();
  const occurrences = new Map();
  let size = 0;
  let returnExit;
  let throwExit;

  function grow() {
    if (++size > maxOperations) throw new TooLarge(`This body exceeds ${maxOperations} operations and blocks. None are shown.`);
  }

  /** @returns {Block} */
  function block() {
    grow();
    const next = { id: `${definition.id}:b${blocks.length}`, operations: [], exits: [] };
    blocks.push(next);
    return next;
  }

  function edge(from, to, kind = 'next') {
    from.exits.push({ to: to.id, kind });
  }

  function emit(at, kind, syntax, extra, end) {
    const span = site(syntax, end);
    if (!span) return;
    grow();
    const { text, line, endLine } = span;
    const reference = kind === 'read' || kind === 'write' ? classify(syntax) : undefined;
    // Only identical sites compete for an ordinal. Inserting another operation
    // earlier in the function must not retarget an existing manual probe.
    const anchor = createHash('sha256').update(JSON.stringify([
      definition.id, kind, text, extra?.binding, extra?.target, extra?.externalModule, reference,
    ])).digest('hex').slice(0, 32);
    const occurrence = (occurrences.get(anchor) ?? 0) + 1;
    occurrences.set(anchor, occurrence);
    /** @type {Operation} */
    const operation = { id: `op-${anchor}-${occurrence}`, kind, text, line, endLine, ...reference, ...extra };
    at.operations.push(operation);
  }

  function opaque(at, syntax, limitation) {
    limitations.add(limitation);
    emit(at, 'unknown', syntax);
    const next = block();
    edge(at, next, 'unknown');
    return next;
  }

  function returned(context) {
    return context.returnTo?.() ?? (returnExit ??= block());
  }

  function thrown(context) {
    return context.throwTo?.() ?? (throwExit ??= block());
  }

  function exitsFrom(at, syntax, kind, context) {
    emit(at, kind, syntax);
    edge(at, kind === 'return' ? returned(context) : thrown(context), kind);
    return null;
  }

  function suspend(at, syntax, context) {
    emit(at, 'await', syntax);
    const resumed = block();
    edge(at, resumed, 'resolve');
    edge(at, thrown(context), 'reject');
    return resumed;
  }

  // Only a handler or finalizer in this function makes a call's failure a
  // path here. Other implicit exceptions stay a stated limitation.
  function mayThrow(at, context) {
    if (!context.throwTo) return at;
    const next = block();
    edge(at, next);
    edge(at, thrown(context), 'throw');
    return next;
  }

  function merge(...incoming) {
    const live = incoming.filter(Boolean);
    if (live.length <= 1) return live[0] ?? null;
    const join = block();
    for (const at of live) edge(at, join);
    return join;
  }

  function fork(at, syntax, kind = 'branch', end) {
    emit(at, kind, syntax, undefined, end);
    const yes = block();
    const no = block();
    edge(at, yes, 'true');
    edge(at, no, 'false');
    return [yes, no];
  }

  /**
   * Route every completion of a protected body through its own copy of a
   * finalizer. An abrupt exit in the finalizer replaces the one that entered it.
   */
  function guarded(context, finalize) {
    const deferred = [];
    function via(destination, kind) {
      let entry;
      return () => {
        if (!entry) {
          entry = block();
          deferred.push({ entry, destination, kind });
        }
        return entry;
      };
    }
    return {
      context: {
        ...context,
        returnTo: via(() => returned(context), 'return'),
        throwTo: via(() => thrown(context), 'throw'),
        breakTo: context.breakTo && via(context.breakTo, 'next'),
        continueTo: context.continueTo && via(context.continueTo, 'repeat'),
        labels: context.labels && new Map([...context.labels].map(([label, { breakTo, continueTo }]) =>
          [label, { breakTo: via(breakTo, 'next'), continueTo: continueTo && via(continueTo, 'repeat') }])),
      },
      close(normal) {
        if (normal) normal = finalize(normal, context);
        for (const { entry, destination, kind } of deferred) {
          const end = finalize(entry, context);
          if (end) edge(end, destination(), kind);
        }
        return normal;
      },
    };
  }

  /** Draw the body, or leave an honest empty room when it exceeds the bounds. */
  function draw(body) {
    try {
      const end = body(block());
      if (end) edge(end, returnExit ??= block(), 'return');
    } catch (error) {
      if (!(error instanceof TooLarge) && !(error instanceof RangeError)) throw error;
      blocks.length = 0;
      limitations.clear();
      limitations.add(error instanceof TooLarge
        ? error.message
        : 'This body is nested too deeply to analyze. No operations are shown.');
    }
    definition.limitations = [...limitations];
  }

  return { block, edge, emit, opaque, returned, thrown, exitsFrom, suspend, mayThrow, merge, fork, guarded, draw, limitations };
}
