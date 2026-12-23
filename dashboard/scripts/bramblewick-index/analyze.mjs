import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import ts from 'typescript-compiler';
import { buildFlow, assignmentOperator, assignmentTargets, unwrap } from './flow.mjs';
import { heldState, markCustomHooks } from './hooks.mjs';
import { isProgramPath, sourceGap } from './repository.mjs';

/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Program} Program */
/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').SourceFile} ProgramFile */
/** @typedef {import('../../src/workspaces/agents/squad/village/program.ts').Definition} Definition */

const virtualRoot = '/bramblewick';
const options = {
  allowJs: true,
  checkJs: false,
  jsx: ts.JsxEmit.Preserve,
  target: ts.ScriptTarget.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  module: ts.ModuleKind.ESNext,
  noEmit: true,
  noLib: true,
  types: [],
};

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

function compilerProgram(sources, entryPath) {
  const byName = new Map(sources.map(source => [`${virtualRoot}/${source.path}`, source.text]));
  const directories = new Set([virtualRoot]);
  for (const filename of byName.keys()) {
    for (let dir = posix.dirname(filename); !directories.has(dir); dir = posix.dirname(dir)) {
      directories.add(dir);
    }
  }
  const host = {
    getSourceFile: (name, target) => {
      const text = byName.get(name);
      return text === undefined ? undefined : ts.createSourceFile(name, text, target, true);
    },
    getDefaultLibFileName: () => '',
    writeFile: () => { throw new Error('The Bramblewick compiler host cannot emit files.'); },
    getCurrentDirectory: () => virtualRoot,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: name => byName.has(name),
    readFile: name => byName.get(name),
    directoryExists: name => directories.has(name),
    getDirectories: () => [],
  };
  host.resolveModuleNameLiterals = (imports, containingFile) => imports.map(specifier =>
    /^\.\.?\//.test(specifier.text) ? ts.resolveModuleName(specifier.text, containingFile, options, host) :
      { resolvedModule: undefined });
  const roots = entryPath ? [virtualRoot + '/' + entryPath] : [...byName.keys()];
  return ts.createProgram(roots, options, host);
}

function withBody(node) {
  return ts.isFunctionLike(node) && node.body !== undefined;
}

function syntaxRange(source, node) {
  const start = node.getStart(source);
  const end = Math.max(start, node.getEnd() - 1);
  return {
    line: source.getLineAndCharacterOfPosition(start).line + 1,
    endLine: source.getLineAndCharacterOfPosition(end).line + 1,
  };
}

function displayName(name) {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text || name.getText();
  }
  if (ts.isComputedPropertyName(name)) {
    const expression = unwrap(name.expression);
    if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) return expression.text;
    return '[computed]';
  }
  return '[binding]';
}

function expressionSite(node) {
  let value = node;
  let parent = node.parent;
  while (parent && unwrap(parent) === node) {
    value = parent;
    parent = parent.parent;
  }
  return { value, parent };
}

function parentAnchor(node) {
  const { value, parent } = expressionSite(node);
  if (!parent) return undefined;
  if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) &&
      parent.initializer === value) return displayName(parent.name);
  if (ts.isExportAssignment(parent)) return 'default';
  if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
    const index = parent.arguments?.indexOf(value) ?? -1;
    if (index >= 0) {
      const callee = unwrap(parent.expression);
      const name = ts.isIdentifier(callee) ? callee.text :
        ts.isPropertyAccessExpression(callee) ? callee.name.text : '<expression>';
      return `<callback ${name} #${index + 1}>`;
    }
  }
  return undefined;
}

function functionKind(node, name) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (ts.isGetAccessorDeclaration(node)) return 'getter';
  if (ts.isSetAccessorDeclaration(node)) return 'setter';
  if (ts.isMethodDeclaration(node)) return 'method';
  if (name.startsWith('<callback ')) return 'callback';
  if (ts.isArrowFunction(node)) return 'arrow';
  return 'function';
}

function canonicalSymbol(checker, symbol) {
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function throughTypes(checker, symbol) {
  const seen = new Set();
  while (symbol && symbol.flags & ts.SymbolFlags.Alias && !seen.has(symbol)) {
    if (symbol.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)) return true;
    seen.add(symbol);
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
  return false;
}

function scopeName(node) {
  if (ts.isClassLike(node) || ts.isModuleDeclaration(node)) {
    return node.name ? displayName(node.name) : parentAnchor(node) ?? '<anonymous class>';
  }
  if (ts.isObjectLiteralExpression(node)) return parentAnchor(node) ?? '<object>';
  return undefined;
}

function isExported(node, checker, publicSymbols) {
  if (ts.getCombinedModifierFlags(node) & (ts.ModifierFlags.Export | ts.ModifierFlags.Default)) return true;
  const { parent } = expressionSite(node);
  if (ts.isExportAssignment(parent)) return true;
  const declaration = ts.isVariableDeclaration(parent) ? parent : node;
  return declaration?.name !== undefined && publicSymbols.has(canonicalSymbol(checker, checker.getSymbolAtLocation(declaration.name)));
}

function memberInfo(node, checker, publicSymbols) {
  const { parent } = expressionSite(node);
  const member = ts.isPropertyDeclaration(parent) || ts.isPropertyAssignment(parent) ? parent : node;
  const owner = member.parent;
  if (!ts.isClassLike(owner) && !ts.isObjectLiteralExpression(owner)) return {};
  const flags = ts.getCombinedModifierFlags(member);
  const visibility = flags & ts.ModifierFlags.Private || (member.name && ts.isPrivateIdentifier(member.name)) ?
    'private' : flags & ts.ModifierFlags.Protected ? 'protected' : 'public';
  return { visibility, ownerExported: isExported(owner, checker, publicSymbols) };
}

function collectDefinitions(source, path, checker, records) {
  const moduleSymbol = checker.getSymbolAtLocation(source);
  const publicSymbols = new Set(moduleSymbol ? checker.getExportsOfModule(moduleSymbol).map(symbol => canonicalSymbol(checker, symbol)) : []);
  const counts = new Map();
  const definitions = [];

  function slot(address, kind, name) {
    const stem = JSON.stringify([address, kind, name]);
    const ordinal = (counts.get(stem) ?? 0) + 1;
    counts.set(stem, ordinal);
    return [...address, [kind, name, ordinal]];
  }

  function visit(node, address, owners) {
    let childAddress = address;
    let childOwners = owners;
    if (withBody(node)) {
      const name = ts.isConstructorDeclaration(node) ? 'constructor' :
        node.name ? displayName(node.name) : parentAnchor(node) ??
        (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Default ? 'default' : '<anonymous>');
      const kind = functionKind(node, name);
      const memberKind = ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Static ? `static ${kind}` : kind;
      childAddress = slot(address, memberKind, name);
      childOwners = [...owners, name];
      const id = `def-${digest(JSON.stringify([path, childAddress])).slice(0, 32)}`;
      /** @type {Definition} */
      const definition = {
        id, name, owner: owners.join('.'), kind, ...syntaxRange(source, node),
        exported: isExported(node, checker, publicSymbols), ...memberInfo(node, checker, publicSymbols),
        blocks: [], limitations: [],
      };
      records.set(node, definition);
      definitions.push(node);
    } else {
      const name = scopeName(node);
      if (name !== undefined) {
        childAddress = slot(address, ts.SyntaxKind[node.kind], name);
        childOwners = [...owners, name];
      }
    }
    ts.forEachChild(node, child => { visit(child, childAddress, childOwners); });
  }

  visit(source, [], []);
  return definitions;
}

// Imports and re-exports contribute links separately from evaluation.
// Function declarations already have their own rooms. Class evaluation with
// side effects stays an explicit boundary until its ordering can be proved.
function moduleStep(node, checker) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isNamespaceExportDeclaration(node) ||
      ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isFunctionDeclaration(node) ||
      ts.isEmptyStatement(node) || ts.isTypeOnlyImportOrExportDeclaration(node) ||
      (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Ambient)) return false;
  if (ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression)) return false;
  if (ts.isModuleDeclaration(node)) {
    const symbol = checker.getSymbolAtLocation(node.name);
    return !symbol || !!(symbol.flags & ts.SymbolFlags.ValueModule);
  }
  if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
    const raw = checker.getSymbolAtLocation(node.expression);
    if (throughTypes(checker, raw)) return false;
    const symbol = canonicalSymbol(checker, raw);
    const erased = ts.SymbolFlags.Type | ts.SymbolFlags.NamespaceModule;
    if (symbol && (symbol.flags & erased) && !(symbol.flags & ts.SymbolFlags.Value)) return false;
  }
  if (ts.isClassDeclaration(node)) {
    return ts.getDecorators(node)?.length || node.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword) ||
      node.members.some(member => ts.isClassStaticBlockDeclaration(member) ||
        (member.name && ts.isComputedPropertyName(member.name)) ||
        (ts.isPropertyDeclaration(member) && member.initializer && (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static)) ||
        (ts.canHaveDecorators(member) && ts.getDecorators(member)?.length) ||
        member.parameters?.some(parameter => ts.getDecorators(parameter)?.length));
  }
  return true;
}

function findReassignments(sources, checker) {
  const reassigned = new Set();
  function visit(node) {
    let target;
    if (ts.isBinaryExpression(node) && assignmentOperator(node.operatorToken.kind)) target = node.left;
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      target = node.operand;
    }
    if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      target = node.initializer;
    }
    if (target) {
      for (const reference of assignmentTargets(target)) {
        if (ts.isIdentifier(reference)) reassigned.add(canonicalSymbol(checker, checker.getSymbolAtLocation(reference)));
      }
    }
    ts.forEachChild(node, visit);
  }
  for (const source of sources) visit(source);
  return reassigned;
}

function unresolvedModule(expression, checker) {
  let root = unwrap(expression);
  while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = unwrap(root.expression);
  if (!ts.isIdentifier(root)) return;
  const declaration = checker.getSymbolAtLocation(root)?.declarations?.[0];
  const imported = declaration && ts.findAncestor(declaration, ts.isImportDeclaration);
  if (imported && ts.isStringLiteralLike(imported.moduleSpecifier) && !checker.getSymbolAtLocation(imported.moduleSpecifier)) {
    return imported.moduleSpecifier.text || undefined;
  }
}

function classifyReference(syntax, owner, checker) {
  let ref = syntax;
  if (ts.isVariableDeclaration(syntax)) ref = syntax.name;
  else if (ts.isBinaryExpression(syntax)) ref = unwrap(syntax.left);
  else if (ts.isDeleteExpression(syntax)) ref = unwrap(syntax.expression);
  else if (ts.isPrefixUnaryExpression(syntax) || ts.isPostfixUnaryExpression(syntax)) ref = unwrap(syntax.operand);
  if (ts.isPropertyAccessExpression(ref) || ts.isElementAccessExpression(ref)) return { reference: 'member' };
  if (!ts.isIdentifier(ref)) return { reference: 'unknown' };

  const symbol = ts.isShorthandPropertyAssignment(ref.parent) ?
    checker.getShorthandAssignmentValueSymbol(ref.parent) : checker.getSymbolAtLocation(ref);
  const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  if (!declaration) return { reference: 'unknown' };
  const scope = ts.findAncestor(declaration.parent, withBody);
  if (scope) return { reference: scope === owner ? 'local' : 'captured' };
  if (!ts.isExternalModule(declaration.getSourceFile())) return { reference: 'unknown' };
  const externalModule = unresolvedModule(ref, checker);
  return { reference: 'module', ...(externalModule && { externalModule }) };
}

function callBinding(node, checker, records, reassigned, malformed) {
  const expr = unwrap(node.expression);
  const externalModule = unresolvedModule(expr, checker);
  if (externalModule) return { binding: 'unresolved', externalModule, ...heldState(node, externalModule, checker) };
  if (records.has(expr)) {
    if (ts.isNewExpression(node) && ts.isArrowFunction(expr)) return { binding: 'unresolved' };
    return { target: records.get(expr).id, binding: 'resolved' };
  }
  let lookup = expr;
  if (ts.isPropertyAccessExpression(expr)) lookup = expr.name;
  if (ts.isElementAccessExpression(expr)) {
    const key = unwrap(expr.argumentExpression);
    if (!ts.isStringLiteralLike(key) && !ts.isNumericLiteral(key)) return { binding: 'unresolved' };
    lookup = key;
  }
  const raw = checker.getSymbolAtLocation(lookup);
  const receiver = ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)
    ? checker.getSymbolAtLocation(expr.expression) : undefined;
  if (throughTypes(checker, raw) || throughTypes(checker, receiver)) return { binding: 'unresolved' };
  const symbol = canonicalSymbol(checker, raw);
  const candidates = new Set();
  let mutable = reassigned.has(symbol);
  for (const declaration of symbol?.declarations ?? []) {
    let implementation = declaration;
    if (ts.isNewExpression(node) && ts.isClassLike(declaration)) {
      implementation = declaration.members.find(member => ts.isConstructorDeclaration(member) && member.body);
    }
    if (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration) || ts.isPropertyDeclaration(declaration)) {
      implementation = declaration.initializer && unwrap(declaration.initializer);
      if (ts.isVariableDeclaration(declaration) && !(declaration.parent.flags & ts.NodeFlags.Const)) mutable = true;
    }
    if (ts.isExportAssignment(declaration)) implementation = unwrap(declaration.expression);
    if (records.has(implementation)) candidates.add(implementation);
  }
  if (candidates.size !== 1) return { binding: 'unresolved' };
  const implementation = candidates.values().next().value;
  if (ts.isNewExpression(node) && ts.isArrowFunction(implementation)) return { binding: 'unresolved' };
  const namespace = receiver?.declarations?.some(ts.isNamespaceImport);
  const resolved = (ts.isIdentifier(expr) || namespace) && !mutable &&
    !malformed.has(node.getSourceFile()) && !malformed.has(implementation.getSourceFile());
  return { target: records.get(implementation).id, binding: resolved ? 'resolved' : 'candidate' };
}

function diagnostic(source, item) {
  return {
    line: source.getLineAndCharacterOfPosition(item.start ?? 0).line + 1,
    message: ts.flattenDiagnosticMessageText(item.messageText, '\n'),
    source: `TS${item.code}`,
  };
}

/**
 * @param {Iterable<{path: string, text?: string, digest?: string, status?: 'unsupported' | 'failed', limitation?: string}>} entries
 * @param {{revision?: string | null, dirty?: boolean | null, limitations?: string[], entryPath?: string}} [input]
 * @returns {Program}
 */
export function analyze(entries, options) {
  entries = [...entries];
  try {
    return analyzeTogether(entries, options);
  } catch (error) {
    // The compiler walks syntax recursively, so one deep file overflows the
    // stack for all of them. Leave out the files that overflow it alone.
    if (!(error instanceof RangeError)) throw error;
    const readable = entries.map(entry => overflows(entry) ?
      { ...entry, status: 'failed', limitation: 'This file is nested too deeply to analyze.' } : entry);
    if (readable.every((entry, i) => entry === entries[i])) throw error;
    return analyzeTogether(readable, options);
  }
}

function overflows(entry) {
  try {
    analyzeTogether([entry]);
    return false;
  } catch (error) {
    if (error instanceof RangeError) return true;
    throw error;
  }
}

function analyzeTogether(entries, { revision = null, dirty = null, limitations = [], entryPath } = {}) {
  const sources = [];
  /** @type {Map<string, ProgramFile>} */
  const files = new Map();
  for (const entry of entries) {
    const { path, text } = entry;
    if (!isProgramPath(path) || files.has(path)) throw new Error(`Invalid or duplicate source path: ${JSON.stringify(path)}`);
    const limitation = entry.limitation ?? sourceGap(path) ?? (typeof text !== 'string' ? 'Source text is unavailable.' : undefined);
    const status = entry.status ?? (limitation ? 'unsupported' : 'analyzed');
    files.set(path, {
      path, digest: typeof text === 'string' ? digest(text) : entry.digest ?? digest(''), status,
      definitions: [], limitations: limitation ? [limitation] : [], diagnostics: [],
    });
    if (status === 'analyzed') sources.push({ path, text });
  }
  const project = compilerProgram(sources, entryPath);
  if (entryPath) {
    for (const path of files.keys())
      if (path !== entryPath && !project.getSourceFile(virtualRoot + '/' + path)) files.delete(path);
  }
  const checker = project.getTypeChecker();
  const records = new Map();
  const malformed = new Set();
  const sourcesByFile = new Map();
  for (const { path } of sources) {
    const source = project.getSourceFile(`${virtualRoot}/${path}`);
    if (!source) continue;
    const file = files.get(path);
    file.diagnostics = project.getSyntacticDiagnostics(source).map(item => diagnostic(source, item));
    if (file.diagnostics.length) malformed.add(source);
    sourcesByFile.set(source, { file, nodes: collectDefinitions(source, path, checker, records) });
  }
  const reassigned = findReassignments(sourcesByFile.keys(), checker);
  for (const [source, { file, nodes }] of sourcesByFile) {
    const boundaries = new Set();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (specifier && ts.isStringLiteralLike(specifier) && !checker.getSymbolAtLocation(specifier)) {
        boundaries.add(`Module ${JSON.stringify(specifier.text)} is outside the resolved source graph.`);
      }
    }
    file.limitations.push(...boundaries);
    if (boundaries.size) file.status = 'partial';
    if (malformed.has(source)) {
      file.status = nodes.length ? 'partial' : 'failed';
      file.limitations.push('The compiler reported syntax errors. Any listed interiors come from its recovered syntax.');
    }
    function projectFlow(node, definition, moduleBody) {
      buildFlow(node, definition, records,
        expression => callBinding(expression, checker, records, reassigned, malformed),
        syntax => classifyReference(syntax, node, checker), moduleBody);
    }
    for (const node of nodes) {
      const definition = records.get(node);
      projectFlow(node, definition);
      file.definitions.push(definition);
    }
    // The empty lexical address belongs to the file itself. Keep it out of
    // records so a module namespace cannot become a callable target.
    const body = malformed.has(source) ? [] : source.statements.filter(statement => moduleStep(statement, checker));
    if (body.length) {
      /** @type {Definition} */
      const scope = {
        id: `def-${digest(JSON.stringify([file.path, []])).slice(0, 32)}`,
        name: '<module>', kind: 'module', owner: '', exported: false,
        line: syntaxRange(source, body[0]).line, endLine: syntaxRange(source, body.at(-1)).endLine,
        blocks: [], limitations: [],
      };
      projectFlow(source, scope, body);
      if (scope.blocks.some(block => block.operations.length)) file.definitions.push(scope);
    }
    if (file.definitions.some(definition => definition.limitations.length)) {
      if (file.status === 'analyzed') file.status = 'partial';
      file.limitations.push('Some interiors contain explicit unsupported or unresolved control-flow boundaries.');
    }
  }
  markCustomHooks([...files.values()].flatMap(file => file.definitions));
  return {
    format: 'bramblewick.program/1', revision, dirty, analyzer: `Bramblewick indexer 4 · TypeScript ${ts.version}`,
    configuration: 'Isolated TypeScript compiler host: ESNext syntax, JSX preserve, allowJs, and relative Node-style source resolution. Repository configuration, packages, ambient libraries, and plugins are excluded.',
    files: [...files.values()].sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path)),
    limitations: [
      'Syntax, symbol bindings, and possible control-flow paths only. Runtime values, execution, traces, and coverage are absent.',
      'Calls and constructors with a local exception handler or finalizer have possible throw paths. Other implicit exceptions, callback invocation, side effects, and runtime overrides are unknown.',
      'A hook or state holder is recognized by the module it is imported from. A custom hook must also resolve to a body that reaches one. Holders behind other packages stay ordinary external calls.',
      'Operation IDs include the definition, kind, source text, binding and occurrence. Identical sites can change ordinal when added or removed.',
      'Definition IDs use lexical ownership, names, and source paths. An ordinal distinguishes declarations with the same anchor.',
      ...limitations,
    ],
  };
}
