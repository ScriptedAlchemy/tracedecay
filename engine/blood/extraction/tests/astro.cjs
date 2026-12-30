const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture } = require('../support.cjs');

const kinds = file => file.nodes.map(node => [node.kind, node.name]);

test('test_astro_file_node', async () => {
  const file = await extract('page.astro', `---
const x = 1;
---
<h1>hi</h1>`);
  assert.deepEqual(file.names('file'), ['page.astro']);
});

test('test_astro_frontmatter_function_extracted', async () => {
  const file = await extract('page.astro', `---
export function formatTitle(t: string): string {
    return t.toUpperCase();
}
---
<html></html>`);
  assert.equal(file.node('formatTitle').visibility, 'public');
});

test('test_astro_line_numbers_are_original_file_positions', async () => {
  const file = await extract('greet.astro', `---

export function greet(): void {}
---
<p>hi</p>`);
  assert.equal(file.node('greet').startLine, 2);
});

test('test_astro_no_frontmatter_returns_file_node_only', async () => {
  const file = await extract('static.astro', '<html><body><h1>Static</h1></body></html>');
  assert.deepEqual(kinds(file), [['file', 'static.astro']]);
});

test('test_astro_template_markup_does_not_produce_symbols', async () => {
  const file = await extract('page.astro', `---
const greeting = 'hello';
---
<p class="text-lg">{greeting}</p>
<script>window.foo = 1;</script>`);
  assert.deepEqual(kinds(file), [['file', 'page.astro'], ['const', 'greeting']]);
});

test('test_astro_fixture', async () => {
  assert.deepEqual(kinds(await fixture('sample.astro')), [
    ['file', 'sample.astro'], ['use', './Hero.astro'], ['use', 'astro:content'], ['interface', 'Props'],
    ['const', '<anonymous>'], ['function', 'formatTitle'], ['const', 'greeting'],
  ]);
});

test('test_astro_reads_only_the_script_at_its_own_lines', async () => {
  const file = await extract('page.astro', `---
const title = "界";
export function read() { load(); }
---
<h1>界 { other(); }</h1>
`);
  assert.deepEqual(file.nodes.map(node => [node.name, node.startLine]), [['page.astro', 0], ['title', 1], ['read', 2]]);
  assert.deepEqual(file.references.map(row => [row.name, row.line]), [['load', 2]]);
});

test('astro_artifact_wrapper_does_not_drop_frontmatter_type_import_evidence', async () => {
  const file = await extract('src/components/Card.astro',
    `---
import type { Card as CardModel } from "../models/card";
---
<Card />
`);
  // The statement is one node, and the binding is only an import row at its place in the whole file.
  assert.deepEqual(kinds(file), [['file', 'src/components/Card.astro'], ['use', '../models/card']]);
  assert.deepEqual(file.everything().imports,
    [['../models/card', 'Card', 'CardModel', 'type', '18-35', '1:14', { relative: true }]]);
});

test('a_fence_is_three_dashes_and_opens_on_the_first_line', async () => {
  const script = 'const a = b();';
  const read = [['file', 'a.astro'], ['const', 'a']];
  const nothing = [['file', 'a.astro']];
  for (const [source, expected] of [
    [`  ---\n${script}\n  ---\n<b/>\n`, read], [`---  \n${script}\n--- \n<b/>\n`, read],
    // Without a closing fence the script runs to the end.
    [`---\n${script}\n`, read],
    [`----\n${script}\n----\n<b/>\n`, nothing], [`+++\n${script}\n+++\n<b/>\n`, nothing],
    [`<b/>\n---\n${script}\n---\n`, nothing], [`\n---\n${script}\n---\n`, nothing],
  ]) assert.deepEqual(kinds(await extract('a.astro', source)), expected, source);
});

// Every row that small files have. Only the script between the first two fences is read.

test('an Astro page has the rows of its script and no others', async () => {
  const file = await extract('kit/kit.astro', `---
import Card, { type Model } from '../models/card';
export interface Props { title: string }
const { title } = Astro.props;
const label = shout(title);
function shout(text: Model): string { return text.é(); }
---
<Card title={label} on={hidden()} />
<script>track();</script>
---
const outside = 1;
---
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.astro', 'kit/kit.astro', 'public', '0:0-11:0', null],
      ['use', 'kit/kit.astro::../models/card', '../models/card', 'private', '1:0-1:50', "import Card, { type Model } from '../models/card';"],
      ['interface', 'kit/kit.astro::Props', 'Props', 'public', '2:7-2:40', 'interface Props'],
      ['const', 'kit/kit.astro::<anonymous>', '<anonymous>', 'private', '3:6-3:29', '{ title } = Astro.props'],
      ['const', 'kit/kit.astro::label', 'label', 'private', '4:6-4:26', 'label = shout(title)'],
      ['function', 'kit/kit.astro::shout', 'shout', 'private', '5:0-5:57', 'function shout(text: Model): string'],
    ],
    edges: [
      ['contains', 'kit/kit.astro', 'kit/kit.astro::../models/card', 1],
      ['contains', 'kit/kit.astro', 'kit/kit.astro::Props', 2],
      ['contains', 'kit/kit.astro', 'kit/kit.astro::<anonymous>', 3],
      ['contains', 'kit/kit.astro', 'kit/kit.astro::label', 4],
      ['contains', 'kit/kit.astro', 'kit/kit.astro::shout', 5],
    ],
    references: [
      ['uses', 'kit/kit.astro::../models/card', '../models/card', '1:0'],
      ['calls', 'kit/kit.astro::label', 'shout', '4:14'],
      ['uses', 'kit/kit.astro::shout', 'Model', '5:21'],
      ['calls', 'kit/kit.astro::shout', 'text.é', '5:45'],
    ],
    imports: [
      ['../models/card', 'default', 'Card', 'value', '11-15', '1:7', { relative: true }],
      ['../models/card', 'Model', 'Model', 'type', '19-29', '1:15', { relative: true }],
    ],
    types: [
      ['kit/kit.astro::shout', { kind: 'receiver', by: 'named', name: 'Model', constructor: false, startByte: 200, endByte: 207 }],
    ],
  });
  // The scope lookups read each node of the script about once.
  assert.ok(file.visits > 0 && file.visits < 150, `${file.visits} visits`);
});
