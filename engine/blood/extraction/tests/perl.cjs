const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

test('test_perl_call_sites', async () => {
  const file = await fixture('sample.pl');
  // `croak` is a plain call, `main::log_message` a qualified one, and `->` calls keep their receiver.
  for (const name of ['main::log_message', 'Connection->new', '$conn->connect', 'croak']) {
    assert.ok(file.calls().includes(name), name);
  }
});

test('test_perl_signatures', async () => {
  const file = await fixture('sample.pl');
  const { signature } = file.node('log_message', 'function');
  assert.ok(signature.includes('sub') && signature.includes('log_message'), signature);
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
  assert.deepEqual(file.calls(), [
    'log_message', 'main::log_message', 'Connection->new', '$conn->connect', 'croak', 'croak',
  ]);
  const children = owner => file.pairs('contains').filter(([parent]) => parent === owner).map(([, child]) => child);
  assert.deepEqual(children('Connection'), ['new', 'connect', 'disconnect', 'is_connected']);
  assert.deepEqual(children('Pool'), ['new', 'acquire', 'release']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'sub tiny { return 1; }\n');
  const file = await extract('region.pl', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.pl', 'region.pl', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.pl::tiny', 'tiny', 'public', `${lines}:0-${lines + 1}:0`, 'sub tiny { return 1; }'],
    ],
    edges: [['contains', 'region.pl', 'region.pl::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that small files have.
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
      // Only a single `our` variable without lowercase letters and digits is a constant.
      ['const', 'kit/kit.pl::LIMIT', 'LIMIT', 'public', '3:0-3:14', 'our $LIMIT = 3'],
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
