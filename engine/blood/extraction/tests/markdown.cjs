const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { extract, padded, read } = require('../support.cjs');

/** The ID of the file node of `path`, which is what a link to that file points at. */
const fileId = path => `file:${createHash('sha256').update(`${path}:file:${path}:0`).digest('hex').slice(0, 32)}`;

/** `[name of the owner, target ID]` of every link, in order. */
const uses = file => file.edges.filter(edge => edge.kind === 'uses')
  .map(edge => [file.owner(edge.source).name, edge.target]);

test('test_markdown_header_hierarchy', async () => {
  const file = await extract('README.md', '# Top\n\n## Section1\n\n### Deep\n\n## Section2');
  assert.deepEqual(file.pairs('contains'), [
    ['README.md', 'Top'], ['Top', 'Section1'], ['Section1', 'Deep'], ['Top', 'Section2'],
  ]);
});

test('test_markdown_skips_external_links', async () => {
  const file = await extract('README.md', 'Check [Google](https://google.com) and [main](src/main.rs).');
  assert.deepEqual(uses(file), [['README.md', fileId('src/main.rs')]],
    'only the repository code link becomes a uses edge');
});

test('test_markdown_skips_non_code_links', async () => {
  // .png is not a code extension, so only the .rs link is an edge.
  const file = await extract('README.md', 'See [image](docs/image.png) and [lib](src/lib.rs).');
  assert.deepEqual(uses(file), [['README.md', fileId('src/lib.rs')]]);
});

test('test_markdown_handles_empty_file', async () => {
  const file = await extract('README.md', '');
  assert.equal(file.all('file').length, 1);
});

test('test_markdown_handles_no_headers', async () => {
  const file = await extract('README.md', 'Just some plain text without any headers.');
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name]), [['file', 'README.md']]);
});

test('test_markdown_multiple_links_same_line', async () => {
  const file = await extract('README.md', 'See [main](src/main.rs) and [lib](src/lib.rs).');
  // Edges of one line are ordered by their target's ID.
  assert.deepEqual(uses(file), [['README.md', fileId('src/lib.rs')], ['README.md', fileId('src/main.rs')]]);
});

test('test_markdown_handles_header_with_punctuation', async () => {
  const file = await extract('README.md', '# Hello, World! (2024)');
  assert.deepEqual(file.names('module'), ['Hello, World! (2024)']);
});

test('test_markdown_link_inside_heading_emits_uses_edge', async () => {
  const file = await extract('README.md', '## See [main](src/main.rs)\n');
  assert.deepEqual(uses(file), [['See [main](src/main.rs)', fileId('src/main.rs')]],
    'the edge belongs to the heading, not to the file');
});

test('test_markdown_link_in_heading_does_not_double_count_body_links', async () => {
  // One edge for each link, both under the heading.
  const file = await extract('README.md', '# [foo](src/foo.rs)\n\nSee also [bar](src/bar.rs).\n');
  assert.deepEqual(uses(file), [
    ['[foo](src/foo.rs)', fileId('src/foo.rs')],
    ['[foo](src/foo.rs)', fileId('src/bar.rs')],
  ]);
});

// The front matter of this file is never closed, so the whole file is metadata. An earlier grammar never finished it.
test('yaml_frontmatter_hang_reproducer', { timeout: 5_000 }, async () => {
  const source = readFileSync(join(__dirname, '../../../../tests/fixtures/markdown_yaml_frontmatter_hang.md'), 'utf8');
  const started = performance.now();
  const file = await read('t.md', source);
  const seconds = (performance.now() - started) / 1000;
  assert.ok(seconds < 1, `should parse fast, took ${seconds.toFixed(3)}s`);
  assert.deepEqual(file.nodes.map(node => [node.kind, node.name]), [['file', 't.md']]);
});

test('frontmatter_is_opaque', async () => {
  // Front matter that looks like a heading or a list is still metadata.
  const file = await read('doc.md',
    '---\ntitle: My Doc\n# this is yaml comment style\n- bogus\n---\n\n# Real Heading\n');
  assert.deepEqual(file.names('module'), ['Real Heading']);
});

test('local_link_keeps_the_exact_path_after_removing_file_scheme', async () => {
  const file = await extract('docs/index.md',
    '[source](<file:../src/My File.R>) [remote](https://example.org/main.rs) [data](x.r)');
  assert.deepEqual(file.edges,
    [{ source: fileId('docs/index.md'), target: fileId('../src/My File.R'), kind: 'uses', line: 0 }]);
});

test('unicode_reference_keeps_its_nested_owner_when_defined_in_another_section', async () => {
  const file = await extract('doc.md', '# First\n## Details\n[entry][ΟΣ\u{2003}  CAFÉ]\n'
    + '# Second\n## Details\n[other](src/lib.rs)\n\n[ος café]: src/main.rs\n');
  assert.deepEqual(file.edges.filter(edge => edge.kind === 'uses')
    .map(edge => [file.owner(edge.source).qualifiedName, edge.line, edge.target]), [
    ['doc.md > First > Details', 2, fileId('src/main.rs')],
    ['doc.md > Second > Details', 5, fileId('src/lib.rs')],
  ]);
});

test('crlf_sections_trim_blank_lines_and_count_body_bytes', async () => {
  const file = await extract('doc.md', '# Top\r\n## One\r\ncafé  \r\n \t\r\n## Two\r\n終\r\n\r\n# Next\r\n');
  assert.deepEqual(file.all('module').map(node => [node.name, node.startLine, node.endLine, node.endColumn]), [
    ['Top', 0, 5, 3],
    ['One', 1, 2, 7],
    ['Two', 4, 5, 3],
    ['Next', 7, 7, 6],
  ]);
});

test('carriage_return_headings_retain_the_shared_source_row', async () => {
  const file = await extract('doc.md', '# A\r# B\n');
  assert.deepEqual(file.all('module').map(node => [node.name, node.endLine, node.endColumn]), [['A', 0, 7], ['B', 0, 7]]);
});

test('markdown_keeps_reference_order_and_resolves_definitions', async () => {
  const source = '[ref][r]\n\n[direct](b.rs)\n\n[r]: a.rs\n';
  for (const [text, first] of [[source, 'a.rs'], [source.replaceAll('a.rs', 'c.rs'), 'c.rs']]) {
    const file = await extract('doc.md', text);
    assert.deepEqual(file.edges.map(edge => [edge.line, edge.target]), [[0, fileId(first)], [2, fileId('b.rs')]]);
  }
});

test('atx_and_setext_headings_become_modules', async () => {
  const file = await extract('docs/plans/x.md', `Setext One
==========

## ATX Two

Setext Two
----------
`);
  assert.deepEqual(file.names('module'), ['Setext One', 'ATX Two', 'Setext Two']);
  assert.equal(file.node('ATX Two').qualifiedName, 'docs/plans/x.md > Setext One > ATX Two');
});

test('heading_path_qualified_names_include_file_and_ancestors', async () => {
  const file = await read('docs/plans/x.md', '# H1\n\n## H2\n\n### H3\n');
  assert.deepEqual(file.all('module').map(node => node.qualifiedName), [
    'docs/plans/x.md > H1',
    'docs/plans/x.md > H1 > H2',
    'docs/plans/x.md > H1 > H2 > H3',
  ]);
});

test('section_span_covers_body_until_next_same_or_higher_heading', async () => {
  const file = await read('docs/plans/x.md', `# Alpha

alpha body

## Nested

nested body

# Beta

beta body
`);
  assert.deepEqual(file.all('module').map(node => [node.name, node.startLine, node.endLine]), [
    ['Alpha', 0, 6], ['Nested', 4, 6], ['Beta', 8, 10],
  ]);
});

test('fenced_code_hash_lines_are_not_headings', async () => {
  const file = await read('docs/plans/x.md', `# Real

\`\`\`markdown
# Fake heading
\`\`\`

## Still real
`);
  assert.deepEqual(file.names('module'), ['Real', 'Still real']);
  assert.ok(file.node('Real').endLine >= 4, 'fenced body stays inside the section');
});

test('duplicate_heading_titles_keep_unique_ids', async () => {
  const file = await read('docs/plans/x.md', '# Repeat\n\n## Child\n\n# Repeat\n');
  const repeats = file.all('module').filter(node => node.name === 'Repeat');
  assert.equal(repeats.length, 2);
  assert.notEqual(repeats[0].id, repeats[1].id);
  assert.equal(repeats[0].qualifiedName, repeats[1].qualifiedName);
});

test('reference_style_links_emit_uses_edges', async () => {
  const file = await extract('docs/plans/x.md', `# Docs

See [entry][main] and [src/lib.rs][] plus [src/main.rs].

[main]: src/main.rs
[src/lib.rs]: src/lib.rs
[src/main.rs]: src/main.rs
`);
  // A full, a collapsed and a shortcut reference.
  assert.deepEqual(uses(file).map(([, target]) => target).sort(),
    [fileId('src/main.rs'), fileId('src/main.rs'), fileId('src/lib.rs')].sort());
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', '# Tiny\n');
  const file = await extract('region.md', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.md', 'region.md', 'public', `0:0-${lines}:0`, null],
      ['module', 'region.md > Tiny', 'Tiny', 'public', `${lines}:0-${lines}:6`, '# Tiny'],
    ],
    edges: [['contains', 'region.md', 'region.md > Tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every heading and link has these rows and no others', async () => {
  const file = await extract('docs/kit.md', `+++
source = "[kit](meta.rs)"
+++

The [guide] comes first.

# The Kit #

> Read [the tool](<tools/My Tool.sh> "Tool") or ![art](file:art/draw.py).

| Part | Source             |
| ---- | ------------------ |
| Box  | [box](src/cell.rs) |

Parts
-----

- [box][Box  File], [lid][], ![hinge][] and [![icon](icon.py)](src/icon.rs)
- [site](https://example.com/kit.rs), [old site](http://example.com/kit.rs) and ![pin][hinge]
- [notes](notes.txt), [lost][] and [line](src/box.rs#L3)

#### Deep [link](src/deep.go)

\`\`\`sh
# Not a heading, [not a link](src/code.rs)
\`\`\`

Tail
====

[guide]: guide.py
[box file]: <src/box.rs>
[lid]: src/old.rs
[Lid]: file:src/lid.rs 'Lid'
[hinge]: src/hinge.rs

# \u{a0}
`);
  const kit = 'docs/kit.md > The Kit #';
  const deep = `${kit} > Parts > Deep [link](src/deep.go)`;
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'docs/kit.md', 'docs/kit.md', 'public', '0:0-36:0', null],
      // The closing hash of a heading stays in its title.
      ['module', kit, 'The Kit #', 'public', '6:0-25:3', '# The Kit #'],
      // An underlined heading has the signature of one with hashes.
      ['module', `${kit} > Parts`, 'Parts', 'public', '14:0-25:3', '## Parts'],
      // A heading may skip levels.
      ['module', deep, 'Deep [link](src/deep.go)', 'public', '21:0-25:3', '#### Deep [link](src/deep.go)'],
      // The heading with only a no-break space has no title, so it is text of the last section.
      ['module', 'docs/kit.md > Tail', 'Tail', 'public', '27:0-36:4', '# Tail'],
    ],
    // Edges of one line are in the order of their IDs. No edge: a link in a table, an image named by
    // its own text, a path with a line number, and what is not code of this repository.
    edges: [
      ['uses', 'docs/kit.md', fileId('guide.py'), 4],
      ['contains', 'docs/kit.md', kit, 6],
      ['uses', kit, fileId('tools/My Tool.sh'), 8],
      ['uses', kit, fileId('art/draw.py'), 8],
      ['contains', kit, `${kit} > Parts`, 14],
      ['uses', `${kit} > Parts`, fileId('icon.py'), 17],
      // The last definition of a label counts.
      ['uses', `${kit} > Parts`, fileId('src/lid.rs'), 17],
      ['uses', `${kit} > Parts`, fileId('src/box.rs'), 17],
      ['uses', `${kit} > Parts`, fileId('src/icon.rs'), 17],
      ['uses', `${kit} > Parts`, fileId('src/hinge.rs'), 18],
      ['uses', deep, fileId('src/deep.go'), 21],
      ['contains', `${kit} > Parts`, deep, 21],
      ['contains', 'docs/kit.md', 'docs/kit.md > Tail', 27],
    ],
  });
});

// The grammar wants a newline after a heading with hashes, and reports an error without one. This file keeps its rows.
test('a heading that ends the file without a newline is reported as an error', async () => {
  const file = await extract('kit.md', '# Kit\n## Parts');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.md', 'kit.md', 'public', '0:0-1:0', null],
      ['module', 'kit.md > Kit', 'Kit', 'public', '0:0-1:8', '# Kit'],
      ['module', 'kit.md > Kit > Parts', 'Parts', 'public', '1:0-1:8', '## Parts'],
    ],
    edges: [
      ['contains', 'kit.md', 'kit.md > Kit', 0],
      ['contains', 'kit.md > Kit', 'kit.md > Kit > Parts', 1],
    ],
    lost: ['retained parse incomplete: [SyntaxErrors]'],
  });
});
