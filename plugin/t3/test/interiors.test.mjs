import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { syntaxInteriors } from '../../../dashboard/scripts/bramblewick-index/syntaxFlow.mjs';
import { directoryFor } from '../../../dashboard/src/workspaces/agents/squad/village/program.ts';
import { nativeAddon } from './engineResources.mjs';

const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
const fixtures = join(import.meta.dirname, 'interiors');

/** One file through the packaged engine and the reader's own flow builder. */
async function interiors(path, text) {
  const source = Buffer.from(text);
  const engine = new CodeEngine('interiors', 'fixture');
  try {
    await engine.index([{ path, source: text }]);
    const { files: [{ language }], symbols, relations } = await engine.facts(false);
    const syntax = await engine.syntax(path);
    assert.equal(syntax.state, 'rows');
    assert.equal(syntax.digest, 'sha256:' + createHash('sha256').update(source).digest('hex'));
    const declarations = symbols.map(row => ({ row, definition: { id: row.id, name: row.name, kind: row.kind, owner: '',
      line: row.startLine, endLine: row.endLine, exported: false, blocks: [], limitations: [] } }));
    const { added, limitations } = syntaxInteriors({ path, source, language, syntax, declarations, relations });
    const definitions = [...declarations.map(row => row.definition), ...added].sort((a, b) => a.line - b.line || b.endLine - a.endLine);
    const file = { path, digest: 'fixture', status: 'partial', definitions, limitations, diagnostics: [] };
    const { definitions: byId } = directoryFor({ files: [file] });
    return { file, byId };
  } finally {
    engine.close();
  }
}

/** A room as a person would check it against the source, then why the other declarations have none. */
function draw({ file, byId }) {
  const signs = file.definitions.filter(definition => !definition.blocks.some(block => block.operations.length))
    .map(({ name, kind, line, limitations }) => `- ${name} (${kind}) L${line}: ${limitations.join(' ')}`);
  return file.definitions.filter(definition => definition.blocks.length).map(({ name, kind, line, blocks, limitations }) => {
    const number = new Map(blocks.map((block, i) => [block.id, i]));
    return [`## ${name} (${kind}) L${line}`, ...blocks.flatMap(({ operations, exits }, i) => [
      `${i}:`, ...operations.map(({ kind, text, line, role, binding, target, reference, externalModule }) => {
        const where = target && ' -> ' + byId.get(target).definition.name + (binding === 'candidate' ? ' (candidate)' : '');
        return ['  ' + (role ? kind + '/' + role : kind), 'L' + line, text.replace(/\s+/g, ' ').slice(0, 72)].join(' ') +
          (where ?? '') + (externalModule ? ' [' + externalModule + ']' : '') + (reference ? ' {' + reference + '}' : '');
      }), '  => ' + (exits.map(exit => exit.kind + ' ' + number.get(exit.to)).join(', ') || 'end'),
    ]), ...limitations.map(text => '! ' + text)].join('\n');
  }).join('\n\n') + '\n\n## Signs\n' + signs.join('\n') + '\n';
}

for (const path of ['queue.rs', 'jobs.py', 'pool.go']) {
  test(`${path} opens the rooms its source describes`, async () => {
    const drawn = draw(await interiors(path, await readFile(join(fixtures, path), 'utf8')));
    if (process.env.TD_DRAW_INTERIORS) await writeFile(join(process.env.TD_DRAW_INTERIORS, path + '.txt'), drawn);
    assert.equal(drawn, await readFile(join(fixtures, path + '.txt'), 'utf8'));
  });
}
