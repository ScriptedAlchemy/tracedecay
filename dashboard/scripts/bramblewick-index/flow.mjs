import { createHash } from 'node:crypto';
import ts from 'typescript-compiler';

/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Block} Block */
/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Operation} Operation */
/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Definition} Definition */

const S = ts.SyntaxKind;
const updates = new Set([S.PlusPlusToken, S.MinusMinusToken]);
const shortCircuit = new Map([
  [S.AmpersandAmpersandToken, 'true'], [S.BarBarToken, 'false'], [S.QuestionQuestionToken, 'true'],
  [S.AmpersandAmpersandEqualsToken, 'true'], [S.BarBarEqualsToken, 'false'], [S.QuestionQuestionEqualsToken, 'true'],
]);

export function unwrap(node) {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
         ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node) || ts.isPartiallyEmittedExpression(node)) {
    node = node.expression;
  }
  return node;
}

export function assignmentOperator(kind) {
  return kind >= S.FirstAssignment && kind <= S.LastAssignment;
}

export function* assignmentTargets(node) {
  node = unwrap(node);
  if (ts.isArrayLiteralExpression(node)) {
    for (const element of node.elements) yield* assignmentTargets(element);
  } else if (ts.isObjectLiteralExpression(node)) {
    for (const property of node.properties) {
      if (ts.isPropertyAssignment(property)) yield* assignmentTargets(property.initializer);
      if (ts.isShorthandPropertyAssignment(property)) yield property.name;
      if (ts.isSpreadAssignment(property)) yield* assignmentTargets(property.expression);
    }
  } else if (ts.isSpreadElement(node)) {
    yield* assignmentTargets(node.expression);
  } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === S.EqualsToken) {
    yield* assignmentTargets(node.left);
  } else if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    yield node;
  }
}

export function buildFlow(node, definition, records, bindCall, classifyReference, moduleBody) {
  const source = node.getSourceFile();
  const blocks = definition.blocks;
  const limitations = new Set();
  const occurrences = new Map();
  let returnExit;
  let throwExit;

  /** @returns {Block} */
  function block() {
    const next = { id: `${definition.id}:b${blocks.length}`, operations: [], exits: [] };
    blocks.push(next);
    return next;
  }

  function edge(from, to, kind = 'next') {
    from.exits.push({ to: to.id, kind });
  }

  function emit(at, kind, syntax, extra, end = syntax.end) {
    const start = syntax.getStart(source);
    const text = source.text.slice(start, end).trimEnd();
    if (!text) return;
    const reference = kind === 'read' || kind === 'write' ? classifyReference(syntax) : undefined;
    // Only identical sites compete for an ordinal. Inserting another operation
    // earlier in the function must not retarget an existing manual probe.
    const anchor = createHash('sha256').update(JSON.stringify([
      definition.id, kind, text, extra?.binding, extra?.target, extra?.externalModule, reference,
    ])).digest('hex').slice(0, 32);
    const occurrence = (occurrences.get(anchor) ?? 0) + 1;
    occurrences.set(anchor, occurrence);
    /** @type {Operation} */
    const operation = {
      id: `op-${anchor}-${occurrence}`,
      kind, text,
      line: source.getLineAndCharacterOfPosition(start).line + 1,
      endLine: source.getLineAndCharacterOfPosition(start + text.length - 1).line + 1,
      ...reference,
      ...extra,
    };
    at.operations.push(operation);
  }

  function opaque(at, syntax, limitation) {
    limitations.add(limitation);
    emit(at, 'unknown', syntax);
    const next = block();
    edge(at, next, 'unknown');
    return next;
  }

  function exitsFrom(at, syntax, kind, context) {
    emit(at, kind, syntax);
    edge(at, kind === 'return' ? returned(context) : thrown(context), kind);
    return null;
  }

  function returned(context) {
    return context.returnTo?.() ?? (returnExit ??= block());
  }

  function thrown(context) {
    return context.throwTo?.() ?? (throwExit ??= block());
  }

  function suspend(at, syntax, context) {
    emit(at, 'await', syntax);
    const resumed = block();
    edge(at, resumed, 'resolve');
    edge(at, thrown(context), 'reject');
    return resumed;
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

  function evaluateMany(nodes, at, context) {
    for (const child of nodes) at = evaluate(child, at, context);
    return at;
  }

  function reference(at, syntax, context, read) {
    const ref = unwrap(syntax);
    if (ts.isPropertyAccessExpression(ref) || ts.isElementAccessExpression(ref)) {
      at = evaluate(ref.expression, at, context);
      if (ts.isElementAccessExpression(ref)) at = evaluate(ref.argumentExpression, at, context);
    }
    if (read) emit(at, 'read', ref);
    return at;
  }

  function bindingDefaults(name, at, context) {
    if (!ts.isObjectBindingPattern(name) && !ts.isArrayBindingPattern(name)) return at;
    for (const item of name.elements) {
      if (!ts.isBindingElement(item)) continue;
      if (item.propertyName && ts.isComputedPropertyName(item.propertyName)) at = evaluate(item.propertyName.expression, at, context);
      if (item.initializer) {
        const [useDefault, present] = fork(at, item);
        at = merge(evaluate(item.initializer, useDefault, context), present);
      }
      at = bindingDefaults(item.name, at, context);
    }
    return at;
  }

  function declaration(at, syntax, context) {
    at = evaluate(syntax.initializer, at, context);
    at = bindingDefaults(syntax.name, at, context);
    emit(at, 'write', syntax);
    return at;
  }

  function binary(syntax, at, context) {
    const operator = syntax.operatorToken.kind;
    const assignment = assignmentOperator(operator);
    const left = unwrap(syntax.left);
    const destructures = assignment && (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left));
    if (destructures) {
      at = evaluate(syntax.right, at, context);
      return opaque(at, syntax, 'Destructuring assignment targets and their default values are an unresolved boundary.');
    }

    at = assignment ? reference(at, left, context, operator !== S.EqualsToken) : evaluate(left, at, context);
    if (shortCircuit.has(operator)) {
      const [yes, no] = fork(at, syntax);
      const enterOnTrue = shortCircuit.get(operator) === 'true';
      const right = evaluate(syntax.right, enterOnTrue ? yes : no, context);
      if (assignment) emit(right, 'write', syntax);
      return merge(right, enterOnTrue ? no : yes);
    }
    at = evaluate(syntax.right, at, context);
    emit(at, assignment ? 'write' : 'operation', syntax);
    return at;
  }

  function object(syntax, at, context) {
    for (const property of syntax.properties) {
      if (property.name && ts.isComputedPropertyName(property.name)) at = evaluate(property.name.expression, at, context);
      if (ts.isPropertyAssignment(property)) at = evaluate(property.initializer, at, context);
      else if (ts.isShorthandPropertyAssignment(property)) {
        emit(at, 'read', property.name);
        if (property.objectAssignmentInitializer) {
          at = opaque(at, property, 'A shorthand object assignment initializer could not be analyzed.');
        }
      } else if (ts.isSpreadAssignment(property)) {
        at = evaluate(property.expression, at, context);
        emit(at, 'operation', property);
      } else if (records.has(property)) emit(at, 'closure', property, { target: records.get(property).id });
    }
    return at;
  }

  function evaluate(syntax, at, context) {
    if (!syntax) return at;
    syntax = unwrap(syntax);
    if (records.has(syntax)) {
      emit(at, 'closure', syntax, { target: records.get(syntax).id });
    } else if (ts.isOptionalChain(syntax)) {
      at = opaque(at, syntax, 'Optional-chain short-circuiting is an unresolved boundary.');
    } else if (ts.isBinaryExpression(syntax)) {
      at = binary(syntax, at, context);
    } else if (ts.isConditionalExpression(syntax)) {
      const [yes, no] = fork(evaluate(syntax.condition, at, context), syntax.condition);
      at = merge(evaluate(syntax.whenTrue, yes, context), evaluate(syntax.whenFalse, no, context));
    } else if (ts.isCallExpression(syntax) || ts.isNewExpression(syntax)) {
      at = evaluate(syntax.expression, at, context);
      at = evaluateMany(syntax.arguments ?? [], at, context);
      emit(at, 'call', syntax, bindCall(syntax));
      if (context.throwTo) {
        const next = block();
        edge(at, next);
        edge(at, thrown(context), 'throw');
        at = next;
      }
    } else if (ts.isAwaitExpression(syntax)) {
      at = suspend(evaluate(syntax.expression, at, context), syntax, context);
    } else if (ts.isIdentifier(syntax) || ts.isPropertyAccessExpression(syntax) || ts.isElementAccessExpression(syntax) ||
               syntax.kind === S.ThisKeyword || syntax.kind === S.SuperKeyword) {
      at = reference(at, syntax, context, true);
    } else if (ts.isPrefixUnaryExpression(syntax) || ts.isPostfixUnaryExpression(syntax)) {
      const update = updates.has(syntax.operator);
      at = update ? reference(at, syntax.operand, context, true) : evaluate(syntax.operand, at, context);
      emit(at, update ? 'write' : 'operation', syntax);
    } else if (ts.isDeleteExpression(syntax)) {
      if (ts.isOptionalChain(unwrap(syntax.expression))) {
        return opaque(at, syntax, 'Optional-chain deletion is an unresolved boundary.');
      }
      at = reference(at, syntax.expression, context, false);
      emit(at, 'write', syntax);
    } else if (ts.isTypeOfExpression(syntax) || ts.isVoidExpression(syntax) || ts.isSpreadElement(syntax)) {
      at = evaluate(syntax.expression, at, context);
      emit(at, 'operation', syntax);
    } else if (ts.isTemplateExpression(syntax)) {
      at = evaluateMany(syntax.templateSpans.map(span => span.expression), at, context);
      emit(at, 'operation', syntax);
    } else if (ts.isArrayLiteralExpression(syntax)) {
      at = evaluateMany(syntax.elements, at, context);
      emit(at, 'operation', syntax);
    } else if (ts.isObjectLiteralExpression(syntax)) {
      at = object(syntax, at, context);
      emit(at, 'operation', syntax);
    } else if (ts.isLiteralExpression(syntax) || syntax.kind === S.TrueKeyword ||
               syntax.kind === S.FalseKeyword || syntax.kind === S.NullKeyword ||
               syntax.kind === S.OmittedExpression || ts.isMetaProperty(syntax)) {
      emit(at, 'operation', syntax);
    } else {
      at = opaque(at, syntax, `'${ts.SyntaxKind[syntax.kind]}' expression evaluation is an unresolved boundary.`);
    }
    return at;
  }

  function loop(syntax, at, context) {
    const head = block();
    const done = block();
    const classic = ts.isForStatement(syntax);
    const enumeration = ts.isForInStatement(syntax) || ts.isForOfStatement(syntax);
    const postTest = ts.isDoStatement(syntax);
    if (classic) {
      const init = syntax.initializer;
      if (init && ts.isVariableDeclarationList(init)) {
        for (const item of init.declarations) at = declaration(at, item, context);
      } else at = evaluate(init, at, context);
    }
    if (enumeration) at = evaluate(syntax.expression, at, context);
    const step = classic && syntax.incrementor ? block() : head;
    const inner = { ...context, breakTo: () => done, continueTo: () => step };
    const bodyStart = block();
    edge(at, postTest ? bodyStart : head);
    const condition = classic ? syntax.condition : enumeration ? undefined : syntax.expression;
    let tested = evaluate(condition, head, context);
    const marker = postTest ? syntax.expression : syntax;
    const prefix = postTest ? undefined : syntax.statement.getStart(source);
    if (enumeration && ts.isForOfStatement(syntax) && syntax.awaitModifier) {
      tested = suspend(tested, syntax.awaitModifier, context);
    }
    emit(tested, 'loop', marker, undefined, prefix);
    if (classic && !condition) edge(tested, bodyStart);
    else {
      edge(tested, bodyStart, 'true');
      edge(tested, done, 'false');
    }

    let bodyEntry = bodyStart;
    if (enumeration) {
      if (ts.isVariableDeclarationList(syntax.initializer)) {
        for (const item of syntax.initializer.declarations) bodyEntry = declaration(bodyEntry, item, context);
      } else {
        const ref = unwrap(syntax.initializer);
        if (ts.isArrayLiteralExpression(ref) || ts.isObjectLiteralExpression(ref)) {
          bodyEntry = opaque(bodyEntry, ref, 'A destructured iteration assignment is an unresolved boundary.');
        } else {
          bodyEntry = reference(bodyEntry, ref, context, false);
          emit(bodyEntry, 'write', ref);
        }
      }
    }
    const bodyEnd = statement(syntax.statement, bodyEntry, inner);
    if (bodyEnd) edge(bodyEnd, step, step === head ? 'repeat' : 'next');
    if (step !== head) edge(evaluate(syntax.incrementor, step, context), head, 'repeat');
    return done;
  }

  function switchFlow(syntax, at, context) {
    let dispatch = evaluate(syntax.expression, at, context);
    const done = block();
    const clauses = syntax.caseBlock.clauses.map(clause => ({ clause, entry: block() }));
    let defaultEntry = done;
    for (const { clause, entry } of clauses) {
      if (ts.isDefaultClause(clause)) {
        defaultEntry = entry;
      } else {
        dispatch = evaluate(clause.expression, dispatch, context);
        emit(dispatch, 'branch', clause.expression);
        edge(dispatch, entry, 'true');
        const next = block();
        edge(dispatch, next, 'false');
        dispatch = next;
      }
    }
    edge(dispatch, defaultEntry);
    for (const [index, { clause, entry }] of clauses.entries()) {
      const fallthrough = statements(clause.statements, entry, { ...context, breakTo: () => done });
      if (fallthrough) edge(fallthrough, clauses[index + 1]?.entry ?? done);
    }
    return done;
  }

  function tryFlow(syntax, at, context) {
    const deferred = [];
    function viaFinally(destination, kind) {
      let entry;
      return () => {
        if (!entry) {
          entry = block();
          deferred.push({ entry, destination, kind });
        }
        return entry;
      };
    }
    const protectedContext = syntax.finallyBlock ? {
      returnTo: viaFinally(() => returned(context), 'return'),
      throwTo: viaFinally(() => thrown(context), 'throw'),
      breakTo: context.breakTo && viaFinally(context.breakTo, 'next'),
      continueTo: context.continueTo && viaFinally(context.continueTo, 'repeat'),
    } : context;

    const catcher = syntax.catchClause;
    const catchEntry = catcher && block();
    const bodyContext = catchEntry ? { ...protectedContext, throwTo: () => catchEntry } : protectedContext;
    let normal = statement(syntax.tryBlock, at, bodyContext);
    if (catcher) {
      const binding = catcher.variableDeclaration;
      const handler = binding ? declaration(catchEntry, binding, protectedContext) : catchEntry;
      normal = merge(normal, statement(catcher.block, handler, protectedContext));
    }

    if (!syntax.finallyBlock) return normal;
    // Each incoming completion needs its own route. An abrupt exit in the
    // finalizer replaces the completion that entered it.
    if (normal) normal = statement(syntax.finallyBlock, normal, context);
    for (const { entry, destination, kind } of deferred) {
      const end = statement(syntax.finallyBlock, entry, context);
      if (end) edge(end, destination(), kind);
    }
    return normal;
  }

  function statement(syntax, at, context) {
    if (ts.isBlock(syntax)) return statements(syntax.statements, at, context);
    if (ts.isIfStatement(syntax)) {
      const [yes, no] = fork(evaluate(syntax.expression, at, context), syntax.expression);
      return merge(statement(syntax.thenStatement, yes, context),
        syntax.elseStatement ? statement(syntax.elseStatement, no, context) : no);
    }
    if (ts.isIterationStatement(syntax, false)) return loop(syntax, at, context);
    if (ts.isSwitchStatement(syntax)) return switchFlow(syntax, at, context);
    if (ts.isReturnStatement(syntax) || ts.isThrowStatement(syntax)) {
      const kind = ts.isReturnStatement(syntax) ? 'return' : 'throw';
      return exitsFrom(evaluate(syntax.expression, at, context), syntax, kind, context);
    }
    if (ts.isBreakStatement(syntax) || ts.isContinueStatement(syntax)) {
      const destination = ts.isBreakStatement(syntax) ? context.breakTo : context.continueTo;
      if (syntax.label || !destination) return opaque(at, syntax, 'A labeled or invalid control transfer is an unresolved boundary.');
      emit(at, 'operation', syntax);
      edge(at, destination(), ts.isContinueStatement(syntax) ? 'repeat' : 'next');
      return null;
    }
    if (ts.isTryStatement(syntax)) return tryFlow(syntax, at, context);
    if (ts.isVariableStatement(syntax)) {
      for (const item of syntax.declarationList.declarations) at = declaration(at, item, context);
      if (syntax.declarationList.flags & ts.NodeFlags.Using) {
        at = opaque(at, syntax, 'Scope-exit resource disposal is an unresolved boundary.');
      }
    } else if (ts.isExpressionStatement(syntax) || ts.isExportAssignment(syntax)) {
      at = evaluate(syntax.expression, at, context);
    } else if (records.has(syntax)) {
      emit(at, 'closure', syntax, { target: records.get(syntax).id });
    } else if (ts.isEmptyStatement(syntax) || ts.isDebuggerStatement(syntax)) {
      emit(at, 'operation', syntax);
    } else if (!ts.isInterfaceDeclaration(syntax) && !ts.isTypeAliasDeclaration(syntax) && !ts.isFunctionDeclaration(syntax)) {
      at = opaque(at, syntax, `'${ts.SyntaxKind[syntax.kind]}' statement control flow is an unresolved boundary.`);
    }
    return at;
  }

  function statements(body, at, context) {
    for (const syntax of body) {
      if (!at) break;
      at = statement(syntax, at, context);
    }
    return at;
  }

  let entry = block();
  if (moduleBody) {
    statements(moduleBody, entry, {});
    definition.limitations = [...limitations];
    return;
  }
  for (const parameter of node.parameters) {
    emit(entry, 'input', parameter);
    if (parameter.initializer) {
      const [missing, present] = fork(entry, parameter);
      entry = merge(evaluate(parameter.initializer, missing, {}), present);
    }
    entry = bindingDefaults(parameter.name, entry, {});
  }
  const fallthrough = ts.isBlock(node.body) ? statement(node.body, entry, {}) :
    exitsFrom(evaluate(node.body, entry, {}), node.body, 'return', {});
  if (fallthrough) edge(fallthrough, returnExit ??= block(), 'return');
  definition.limitations = [...limitations];
}
