const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture } = require('../support.cjs');

const kinds = file => file.nodes.map(node => [node.kind, node.name]);

test('test_svelte_file_node', async () => {
  const file = await extract('Page.svelte', `<script lang="ts">
export function greet(): void {}
</script>
<h1>Hello</h1>`);
  assert.deepEqual(file.names('file'), ['Page.svelte']);
});

test('test_svelte_exported_function_is_pub', async () => {
  const file = await extract('Counter.svelte', `<script lang="ts">
export function increment(n: number): number {
    return n + 1;
}

function internal(): void {}
</script>`);
  assert.deepEqual(file.all('function').map(node => [node.name, node.visibility]),
    [['increment', 'public'], ['internal', 'private']]);
});

test('test_svelte_line_numbers_are_original_file_positions', async () => {
  const file = await extract('greet.svelte', `<script lang="ts">

export function greet(): void {}
</script>
<h1>hi</h1>`);
  assert.equal(file.node('greet').startLine, 2);
});

test('test_svelte_no_script_block_returns_file_node_only', async () => {
  const file = await extract('Static.svelte', `<h1>Hello</h1>
<p>World</p>`);
  assert.deepEqual(kinds(file), [['file', 'Static.svelte']]);
});

test('test_svelte_fixture', async () => {
  assert.deepEqual(kinds(await fixture('sample.svelte')), [
    ['file', 'sample.svelte'], ['const', 'prerender'], ['const', 'ssr'], ['use', 'svelte'], ['interface', 'Props'],
    ['var', '<anonymous>'], ['var', 'doubled'], ['function', 'increment'], ['function', 'fetchData'],
  ]);
});

test('test_svelte_reads_only_the_script_at_its_own_lines', async () => {
  const file = await extract('page.svelte', `<h1>界</h1>
<script lang="ts">
const title = "界";
export function read() { load(); }
</script>
<p>{ other(); }</p>
`);
  assert.deepEqual(file.nodes.map(node => [node.name, node.startLine]), [['page.svelte', 0], ['title', 2], ['read', 3]]);
  assert.deepEqual(file.references.map(row => [row.name, row.line]), [['load', 3]]);
});

test('svelte_artifact_wrapper_does_not_drop_script_type_import_evidence', async () => {
  const file = await extract('src/routes/+page.svelte',
    `<script lang="ts">
import type { Widget as WidgetProps } from "$lib/types";
</script>
<h1>Widget</h1>
`);
  // The statement is one node, and the binding is only an import row at its place in the whole file.
  assert.deepEqual(kinds(file), [['file', 'src/routes/+page.svelte'], ['use', '$lib/types']]);
  assert.deepEqual(file.everything().imports, [['$lib/types', 'Widget', 'WidgetProps', 'type', '33-54', '1:14']]);
});

test('a_script_tag_starts_and_ends_on_a_line_of_its_own', async () => {
  const script = 'const a = b();';
  const read = [['file', 'a.svelte'], ['const', 'a']];
  const nothing = [['file', 'a.svelte']];
  for (const [source, expected] of [
    [`  <script>\n${script}\n  </script>\n<b>{c()}</b>\n`, read],
    // Without a closing tag the script runs to the end.
    [`<script>\n${script}\n`, read],
    // A tag over two lines, or one after other markup, opens no script.
    [`<script\n  lang="ts">\n${script}\n</script>\n`, nothing], [`<b/><script>\n${script}\n</script>\n`, nothing],
  ]) assert.deepEqual(kinds(await extract('a.svelte', source)), expected, source);
});

// Every row that small files have. Both scripts are read, and nothing beside them.

test('a Svelte component has the rows of its scripts and no others', async () => {
  const file = await extract('kit/kit.svelte', `<script module lang="ts">
  export const prerender = true;
</script>

<h1 title="é">{hidden()}</h1>
<script lang="ts">
  import { onMount } from 'svelte';
  let { title }: Props = $props();
  const loud = (text: string): Title => shout(text);
  async function read() { const answer = await fetch(title); return answer.text(); }
  onMount(() => load(title, loud));
</script>
<style>h1 { color: red }</style>
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.svelte', 'kit/kit.svelte', 'public', '0:0-12:0', null],
      ['const', 'kit/kit.svelte::prerender', 'prerender', 'public', '1:15-1:31', 'prerender = true'],
      ['use', 'kit/kit.svelte::svelte', 'svelte', 'private', '6:2-6:35', "import { onMount } from 'svelte';"],
      ['var', 'kit/kit.svelte::<anonymous>', '<anonymous>', 'private', '7:6-7:33', '{ title }: Props = $props()'],
      ['arrow_function', 'kit/kit.svelte::loud', 'loud', 'private', '8:8-8:51', 'loud = (text: string): Title =>'],
      ['function', 'kit/kit.svelte::read', 'read', 'private', '9:2-9:84', 'async function read()', { async: true }],
      ['init_block', 'kit/kit.svelte::<module>', '<module>', 'private', '10:2-10:35', 'onMount(() => load(title, loud));'],
    ],
    edges: [
      ['contains', 'kit/kit.svelte', 'kit/kit.svelte::prerender', 1],
      ['contains', 'kit/kit.svelte', 'kit/kit.svelte::svelte', 6],
      ['contains', 'kit/kit.svelte', 'kit/kit.svelte::<anonymous>', 7],
      ['contains', 'kit/kit.svelte', 'kit/kit.svelte::loud', 8],
      ['contains', 'kit/kit.svelte', 'kit/kit.svelte::read', 9],
      ['contains', 'kit/kit.svelte', 'kit/kit.svelte::<module>', 10],
    ],
    references: [
      ['uses', 'kit/kit.svelte::svelte', 'svelte', '6:2'],
      ['type_of', 'kit/kit.svelte::<anonymous>', 'Props', '7:17'],
      ['calls', 'kit/kit.svelte::<anonymous>', '$props', '7:25'],
      ['uses', 'kit/kit.svelte::loud', 'Title', '8:31'],
      ['calls', 'kit/kit.svelte::loud', 'shout', '8:40'],
      ['calls', 'kit/kit.svelte::read', 'fetch', '9:47'],
      ['calls', 'kit/kit.svelte::read', 'answer.text', '9:68'],
      ['calls', 'kit/kit.svelte::<module>', 'onMount', '10:2'],
      ['calls', 'kit/kit.svelte::<module>', 'load', '10:16'],
      ['uses', 'kit/kit.svelte::<module>', 'loud', '10:28'],
    ],
    imports: [
      ['svelte', 'onMount', 'onMount', 'value', '131-138', '6:11'],
    ],
    types: [
      ['kit/kit.svelte::loud', { kind: 'returns', name: 'Title', promise: false }],
      ['kit/kit.svelte::read', { kind: 'receiver', by: 'factory', name: 'fetch', startByte: 312, endByte: 323 }],
    ],
  });
  // The scope lookups read each node of the script about once.
  assert.ok(file.visits > 0 && file.visits < 150, `${file.visits} visits`);
});
