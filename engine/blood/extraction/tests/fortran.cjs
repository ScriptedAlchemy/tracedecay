const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded, read } = require('../support.cjs');

const PROCEDURES = ['log_message', 'create_endpoint', 'connect_endpoint', 'disconnect_endpoint', 'is_connected'];

test('test_fixture_fortran', async () => {
  const file = await fixture('sample.f90');
  assert.deepEqual(file.names('file'), ['sample.f90']);
  // A program is a function.
  assert.deepEqual(file.names('function'), [...PROCEDURES, 'main']);
  assert.deepEqual(file.names('const'), ['MAX_RETRIES', 'DEFAULT_PORT']);
  assert.deepEqual(file.names('struct'), ['Endpoint', 'PooledEndpoint']);
  assert.deepEqual(file.names('use'), ['networking']);
  assert.deepEqual(file.refs('extends', file.node('PooledEndpoint')), ['Endpoint']);
  assert.deepEqual(file.refs('extends'), ['Endpoint']);
  assert.deepEqual(file.calls(), [
    'trim', 'trim', 'present', 'log_message', 'trim', 'create_endpoint', 'connect_endpoint', 'disconnect_endpoint',
  ]);
  assert.deepEqual(file.pairs('contains'), [
    ['sample.f90', 'networking'], ['networking', 'MAX_RETRIES'], ['networking', 'DEFAULT_PORT'],
    ['networking', 'Endpoint'], ['Endpoint', 'host'], ['Endpoint', 'port'], ['Endpoint', 'connected'],
    ['networking', 'PooledEndpoint'], ['PooledEndpoint', 'pool_size'], ['networking', 'Connectable'],
    ...PROCEDURES.map(name => ['networking', name]), ['sample.f90', 'main'], ['main', 'networking'],
  ]);
});

test('test_fortran_module', async () => {
  const file = await fixture('sample.f90');
  assert.deepEqual(file.names('module'), ['networking']);
});

test('test_fortran_interface', async () => {
  const file = await fixture('sample.f90');
  assert.deepEqual(file.names('interface'), ['Connectable']);
});

test('test_fortran_fields', async () => {
  const file = await fixture('sample.f90');
  assert.deepEqual(file.names('field'), ['host', 'port', 'connected', 'pool_size']);
});

test('test_fortran_call_sites', async () => {
  const file = await fixture('sample.f90');
  const calls = file.calls(file.node('main', 'function'));
  assert.deepEqual(calls.filter(name => name !== 'trim'), ['create_endpoint', 'connect_endpoint', 'disconnect_endpoint']);
  assert.ok(file.calls().includes('log_message'));
});

test('program_calls_keep_their_owner_after_internal_procedures', async () => {
  const file = await extract('owner.f90', `program entry
call outer()
contains
subroutine inner()
call nested()
end subroutine inner
end program entry
`);
  assert.deepEqual(file.callsByOwner().map(([, name, , calls]) => [name, calls]), [['entry', ['outer']], ['inner', ['nested']]]);
});

test('test_fortran_qualified_names', async () => {
  const file = await fixture('sample.f90');
  assert.equal(file.node('log_message', 'function').qualifiedName, 'sample.f90::networking::log_message');
});

// A malformed line can leave a program whose recovered tree has no children to count.
test('a_malformed_expression_keeps_the_rest_of_the_file', async () => {
  for (const levels of [11, 330]) {
    const file = await read('deep.f', `program p\nx = int${'[]'.repeat(levels)}\nend program p
subroutine after()\ncall b()\nend subroutine after\n`);
    assert.deepEqual(file.errors, []);
    assert.equal(file.lost, 'retained parse incomplete: [SyntaxErrors]');
    assert.deepEqual(file.names('function'), ['p', 'after'], `${levels} levels`);
    assert.deepEqual(file.calls(file.node('after')), ['b']);
  }
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'program tiny; end program tiny\n');
  const file = await extract('region.f90', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.f90', 'region.f90', 'public', `0:0-${lines}:0`, null],
      ['function', 'region.f90::tiny', 'tiny', 'public', `${lines}:0-${lines + 1}:0`, 'program tiny; end program tiny'],
    ],
    edges: [['contains', 'region.f90', 'region.f90::tiny', lines]],
  });
  file.assertBorrowed();
});

test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit.f90', `module kit
  use iso_fortran_env
  implicit none
  integer, PARAMETER :: LIMIT = 8
  integer :: total
  integer, save :: count = 1

  type :: Base
    integer :: width
  end type Base

  type, extends(Base) :: Box
    real :: depth, height
  end type Box

  interface Opener
    module procedure open_box
  end interface Opener

contains

  subroutine open_box(b)
    type(Box), intent(in) :: b
    call lift(b)
    total = area(b)
  end subroutine open_box

  integer function area(b)
    type(Box), intent(in) :: b
    area = scale(b%width) * 2
  end function area
end module kit

program main
  use kit
  call open_box(b)
contains
  subroutine inner()
    call deep()
  end subroutine inner
end program main
`);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.f90', 'kit.f90', 'public', '0:0-40:0', null],
      // A block ends at the start of the line after it.
      ['module', 'kit.f90::kit', 'kit', 'public', '0:0-32:0', 'module kit'],
      ['use', 'kit.f90::kit::iso_fortran_env', 'iso_fortran_env', 'public', '1:2-1:21', null],
      // Only a PARAMETER is a constant. Other variables have no rows.
      ['const', 'kit.f90::kit::LIMIT', 'LIMIT', 'public', '3:2-3:33', 'integer, PARAMETER :: LIMIT = 8'],
      ['struct', 'kit.f90::kit::Base', 'Base', 'public', '7:2-10:0', 'type :: Base'],
      ['field', 'kit.f90::kit::Base::width', 'width', 'public', '8:4-8:20', 'integer :: width'],
      ['struct', 'kit.f90::kit::Box', 'Box', 'public', '11:2-14:0', 'type, extends(Base) :: Box'],
      // Of several names in one line only the first has a row.
      ['field', 'kit.f90::kit::Box::depth', 'depth', 'public', '12:4-12:25', 'real :: depth, height'],
      ['interface', 'kit.f90::kit::Opener', 'Opener', 'public', '15:2-18:0', 'interface Opener'],
      ['function', 'kit.f90::kit::open_box', 'open_box', 'public', '21:2-26:0', 'subroutine open_box(b)'],
      ['function', 'kit.f90::kit::area', 'area', 'public', '27:2-31:0', 'integer function area(b)'],
      ['function', 'kit.f90::main', 'main', 'public', '33:0-41:0', 'program main'],
      ['use', 'kit.f90::main::kit', 'kit', 'public', '34:2-34:9', null],
      ['function', 'kit.f90::main::inner', 'inner', 'public', '37:2-40:0', 'subroutine inner()'],
    ],
    edges: [
      ['contains', 'kit.f90', 'kit.f90::kit', 0],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::iso_fortran_env', 1],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::LIMIT', 3],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::Base', 7],
      ['contains', 'kit.f90::kit::Base', 'kit.f90::kit::Base::width', 8],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::Box', 11],
      ['contains', 'kit.f90::kit::Box', 'kit.f90::kit::Box::depth', 12],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::Opener', 15],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::open_box', 21],
      ['contains', 'kit.f90::kit', 'kit.f90::kit::area', 27],
      ['contains', 'kit.f90', 'kit.f90::main', 33],
      ['contains', 'kit.f90::main', 'kit.f90::main::kit', 34],
      ['contains', 'kit.f90::main', 'kit.f90::main::inner', 37],
    ],
    references: [
      ['extends', 'kit.f90::kit::Box', 'Base', '11:2'],
      ['calls', 'kit.f90::kit::open_box', 'lift', '23:4'],
      ['calls', 'kit.f90::kit::open_box', 'area', '24:12'],
      ['calls', 'kit.f90::kit::area', 'scale', '29:11'],
      ['calls', 'kit.f90::main', 'open_box', '35:2'],
      ['calls', 'kit.f90::main::inner', 'deep', '38:4'],
    ],
  });
});
