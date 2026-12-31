const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, readsInPlace } = require('../support.cjs');

test('test_perl_call_sites', async () => {
  const file = await fixture('sample.pl');
  // A qualified call has two rows, and `->` calls keep their receiver.
  assert.deepEqual(file.calls(), [
    'log_message', 'main::log_message', 'Connection->new', '$conn->connect', 'croak', 'croak',
  ]);
});

test('test_perl_signatures', async () => {
  const file = await fixture('sample.pl');
  assert.equal(file.node('log_message', 'function').signature, 'sub log_message {');
});

test('test_fixture_perl', async () => {
  const file = await fixture('sample.pl');
  assert.deepEqual(file.names('file'), ['sample.pl']);
  assert.deepEqual(file.names('use'), ['strict', 'warnings', 'File::Path', 'Carp']);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  // Each package is a module, and its subs are methods.
  assert.deepEqual(file.names('module'), ['Connection', 'Pool']);
  assert.deepEqual(file.names('function'), ['log_message', 'validate_config']);
  assert.deepEqual(file.names('method'), ['new', 'connect', 'disconnect', 'is_connected', 'new', 'acquire', 'release']);
  assert.deepEqual(file.members('Connection'), ['new', 'connect', 'disconnect', 'is_connected']);
  assert.deepEqual(file.members('Pool'), ['new', 'acquire', 'release']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', () =>
  readsInPlace('region.pl', 'sub tiny { return 1; }\n', line =>
    ['function', 'region.pl::tiny', 'tiny', 'public', `${line}:0-${line + 1}:0`, 'sub tiny { return 1; }']));

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/kit.pl', `use strict;
no warnings 'once';

our $LIMIT = 3;
our $lower = 4;
our $LIMIT_2 = 4;
my $OTHER = 5;
our ($A, $B) = (1, 2);

sub grow {
    my ($x) = @_;
    print scale($x);
    helper $x;
    Kit::Util::load(1);
    $x->area->show;
    sub inner { deep(1); }
}

package Kit::Box;

sub new { return Kit->make; }

package Kit::Pile;

sub new { }

package main;

sub late { croak("no"); }
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit/kit.pl', 'kit/kit.pl', 'public', '0:0-28:0', null],
      ['use', 'kit/kit.pl::strict', 'strict', 'public', '0:0-0:11', 'use strict;'],
      ['use', 'kit/kit.pl::warnings', 'warnings', 'public', '1:0-1:19', "no warnings 'once';"],
      // An `our` variable without lowercase letters and digits is a constant, also in a list.
      ['const', 'kit/kit.pl::LIMIT', 'LIMIT', 'public', '3:0-3:14', 'our $LIMIT = 3'],
      ['const', 'kit/kit.pl::B', 'B', 'public', '7:0-7:21', 'our ($A, $B) = (1, 2)'],
      ['const', 'kit/kit.pl::A', 'A', 'public', '7:0-7:21', 'our ($A, $B) = (1, 2)'],
      ['function', 'kit/kit.pl::grow', 'grow', 'public', '9:0-16:1', 'sub grow {'],
      // A package runs to the line before the next one, and `main` has no node.
      ['module', 'kit/kit.pl::Kit::Box', 'Kit::Box', 'public', '18:0-21:0', 'package Kit::Box;'],
      ['method', 'kit/kit.pl::Kit::Box::new', 'new', 'public', '20:0-20:29', 'sub new { return Kit->make; }'],
      ['module', 'kit/kit.pl::Kit::Pile', 'Kit::Pile', 'public', '22:0-25:0', 'package Kit::Pile;'],
      ['method', 'kit/kit.pl::Kit::Pile::new', 'new', 'public', '24:0-24:11', 'sub new { }'],
      // The last sub ends on the line after it.
      ['function', 'kit/kit.pl::late', 'late', 'public', '28:0-29:0', 'sub late { croak("no"); }'],
    ],
    edges: [
      ['contains', 'kit/kit.pl', 'kit/kit.pl::strict', 0],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::warnings', 1],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::LIMIT', 3],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::B', 7],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::A', 7],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::grow', 9],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::Kit::Box', 18],
      ['contains', 'kit/kit.pl::Kit::Box', 'kit/kit.pl::Kit::Box::new', 20],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::Kit::Pile', 22],
      ['contains', 'kit/kit.pl::Kit::Pile', 'kit/kit.pl::Kit::Pile::new', 24],
      ['contains', 'kit/kit.pl', 'kit/kit.pl::late', 28],
    ],
    references: [
      // `print` is built in. A qualified call has two rows. The call in `inner` has no row.
      ['calls', 'kit/kit.pl::grow', 'scale', '11:10'],
      ['calls', 'kit/kit.pl::grow', 'helper', '12:4'],
      ['calls', 'kit/kit.pl::grow', 'Kit::Util::load', '13:4'],
      ['calls', 'kit/kit.pl::grow', 'load', '13:4'],
      ['calls', 'kit/kit.pl::grow', '$x->area', '14:4'],
      ['calls', 'kit/kit.pl::grow', '$x->area->show', '14:4'],
      ['calls', 'kit/kit.pl::Kit::Box::new', 'Kit->make', '20:17'],
      ['calls', 'kit/kit.pl::late', 'croak', '28:11'],
    ],
  });
});

test('a package on one line ends after it starts', async () => {
  for (const prefix of ['', '# hi\n']) {
    const file = await extract('a.pl', `${prefix}package A; package B;`);
    for (const node of file.all('module'))
      assert.ok(node.endLine > node.startLine || node.endColumn > node.startColumn, node.name);
  }
});

test('a package block holds its subs and ends at its brace', async () => {
  const file = await extract('a.pl', 'package A { sub inner { f(); } }\nsub after { g(); }\n');
  assert.deepEqual(file.members('A'), ['inner']);
  assert.deepEqual(file.names('method'), ['inner']);
  assert.deepEqual(file.names('function'), ['after']);
  assert.equal(file.node('A', 'module').endLine, 0);
});

test('a package block leaves the statement package around it open', async () => {
  const file = await extract('a.pl', 'package Out;\npackage In { sub a { } }\nsub b { }\n');
  assert.deepEqual(file.members('Out'), ['In', 'b']);
  assert.deepEqual(file.members('In'), ['a']);
});

test('a double quoted class stays the receiver', async () => {
  const file = await extract('a.pl', 'sub f { "T"->work(); }');
  assert.deepEqual(file.calls(), ['"T"->work']);
});
