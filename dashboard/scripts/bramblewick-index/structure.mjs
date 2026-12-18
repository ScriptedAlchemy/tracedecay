import ts from 'typescript-compiler';
import { assignmentOperator } from './flow.mjs';

// A street needs the shape of every visible file in one read. Parse the
// admitted text in memory, without resolving imports or loading a tsconfig.
// The signature follows ordered syntax and identifiers, ignoring trivia.
export function sourceStructure(path, text) {
  let file;
  try {
    file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
  } catch (error) {
    // Pathologically deep syntax can exhaust the parser's stack. Keep the
    // independently verified native graph available for this address.
    if (error instanceof RangeError) return;
    throw error;
  }
  if (file.parseDiagnostics.length) return;
  const counts = {
    declarations: 0, functions: 0, classes: 0, methods: 0, types: 0, fields: 0,
    imports: 0, calls: 0, branches: 0, loops: 0, awaits: 0, writes: 0, exports: 0,
  };
  let hash = 2166136261;
  const mix = value => { hash = Math.imul(hash ^ value, 16777619); };
  const queue = [file];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    mix(node.kind);
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      for (let j = 0; j < node.text.length; j++) mix(node.text.charCodeAt(j));
    }
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) counts.functions++;
    else if (ts.isClassLike(node)) counts.classes++;
    else if (ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node) || ts.isAccessor(node)) counts.methods++;
    else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) counts.types++;
    else if (ts.isPropertyDeclaration(node)) counts.fields++;
    else if (ts.isVariableDeclaration(node) || ts.isModuleDeclaration(node)) counts.declarations++;
    else if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) counts.imports++;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) counts.imports++;
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) counts.calls++;
    else if (ts.isIfStatement(node) || ts.isConditionalExpression(node) || ts.isCaseClause(node)) counts.branches++;
    else if (ts.isIterationStatement(node, false)) {
      counts.loops++;
      if (ts.isForOfStatement(node) && node.awaitModifier) counts.awaits++;
    } else if (ts.isAwaitExpression(node)) counts.awaits++;
    else if (ts.isBinaryExpression(node) && assignmentOperator(node.operatorToken.kind) ||
      (ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) counts.writes++;
    if (ts.isExportDeclaration(node) || ts.isExportAssignment(node) ||
        node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) counts.exports++;
    ts.forEachChild(node, child => { queue.push(child); });
  }
  counts.declarations += counts.functions + counts.methods + counts.classes + counts.types + counts.fields;
  return { ...counts, shape: hash >>> 0 };
}
