const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded, read } = require('../support.cjs');

/** Names of the nodes that the node `name` directly contains, in order. */
const children = (file, name) => file.pairs('contains').filter(([owner]) => owner === name).map(([, child]) => child);

const MESSAGES = [
  'Endpoint', 'ConnectionConfig', 'AuthConfig', 'ConnectionStatus', 'DisconnectRequest', 'HealthCheckRequest',
  'HealthCheckResponse',
];

test('test_proto_declarations_by_kind', async () => {
  const file = await fixture('sample.proto');
  assert.deepEqual(file.names('use'), ['google/protobuf/timestamp.proto', 'google/protobuf/empty.proto']);
  assert.deepEqual(file.names('proto_message'), MESSAGES);
  assert.deepEqual(file.names('enum'), ['LogLevel']);
  assert.deepEqual(file.names('enum_variant'),
    ['LOG_LEVEL_UNSPECIFIED', 'LOG_LEVEL_DEBUG', 'LOG_LEVEL_INFO', 'LOG_LEVEL_WARNING', 'LOG_LEVEL_ERROR']);
  assert.deepEqual(file.names('proto_service'), ['ConnectionService']);
  assert.deepEqual(file.names('proto_rpc'), ['Connect', 'Disconnect', 'HealthCheck']);
  assert.deepEqual(file.names('field'), [
    'host', 'port', 'tls', 'endpoint', 'max_retries', 'timeout_ms', 'log_level', 'token', 'username', 'auth',
    'round_robin', 'least_connections', 'connected', 'connection_id', 'connection_id', 'connection_id', 'healthy',
    'latency_ms',
  ]);
});

test('test_proto_nested_message', async () => {
  const file = await fixture('sample.proto');
  assert.ok(file.node('AuthConfig', 'proto_message'));
  assert.ok(children(file, 'ConnectionConfig').includes('AuthConfig'));
});

// The visitor recurses once for each nested message.
test('deeply_nested_messages_keep_the_next_declaration', async () => {
  const levels = 2_000;
  const file = await read('deep.proto',
    `syntax = "proto3";\n${'message M { '.repeat(levels)}${'}'.repeat(levels)}\nmessage After {}\n`);
  assert.ok(file.nodes.filter(node => node.name === 'M').length > 100);
  assert.ok(file.node('After'));
});

test('test_proto_field_signature', async () => {
  const file = await fixture('sample.proto');
  const { signature } = file.node('host', 'field');
  assert.ok(signature.includes('string'), 'type');
  assert.ok(signature.includes('1'), 'field number');
});

test('test_proto_service_contains_rpcs', async () => {
  const file = await fixture('sample.proto');
  assert.ok(file.node('ConnectionService', 'proto_service'));
  assert.deepEqual(children(file, 'ConnectionService'), file.names('proto_rpc'));
});

test('test_fixture_proto', async () => {
  const file = await fixture('sample.proto');
  assert.ok(file.all('file').length > 0);
  assert.deepEqual(file.names('package'), ['networking']);
  assert.equal(file.all('use').length, 2);
  assert.deepEqual(file.names('proto_message'), MESSAGES);
  assert.ok(file.node('LogLevel', 'enum'));
  assert.equal(file.all('enum_variant').length, 5);
  assert.deepEqual(file.names('proto_service'), ['ConnectionService']);
  assert.deepEqual([...file.names('proto_rpc')].sort(), ['Connect', 'Disconnect', 'HealthCheck']);
  assert.deepEqual(children(file, 'Endpoint'), ['host', 'port', 'tls']);
  assert.deepEqual(children(file, 'ConnectionConfig'), [
    'endpoint', 'max_retries', 'timeout_ms', 'log_level', 'AuthConfig', 'auth', 'round_robin', 'least_connections',
  ]);
  assert.deepEqual(children(file, 'AuthConfig'), ['token', 'username']);
  assert.deepEqual(children(file, 'ConnectionService'), ['Connect', 'Disconnect', 'HealthCheck']);
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded('//', 'syntax = "proto3";\nmessage Tiny { int32 value = 1; }\n');
  const file = await extract('region.proto', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.proto', 'region.proto', 'public', `0:0-${lines + 1}:0`, null],
      ['proto_message', 'region.proto::Tiny', 'Tiny', 'public', `${lines + 1}:0-${lines + 1}:33`, 'message Tiny'],
      ['field', 'region.proto::Tiny::value', 'value', 'public', `${lines + 1}:15-${lines + 1}:31`, 'int32 value = 1'],
    ],
    edges: [
      ['contains', 'region.proto', 'region.proto::Tiny', lines + 1],
      ['contains', 'region.proto::Tiny', 'region.proto::Tiny::value', lines + 1],
    ],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every declaration has these rows and no others', async () => {
  const file = await extract('kit/box.proto', `syntax = "proto3";
package kit.v1;
import "google/protobuf/empty.proto";
import 'kit/lid.proto';
option java_package = "com.kit";

// A box.
message Box {
  option deprecated = true;
  reserved 9;
  string name = 1;
  repeated kit.v1.Lid lids = 2 [deprecated = true];
  map<string, int32> sizes = 3;
  oneof side {
    int32 left = 4;
    Lid right = 5;
  }
  message Pin { bool bent = 1; }
  enum State {
    option allow_alias = true;
    OPEN = 0; SHUT = 0x1 [deprecated = true];
    LOST = -1;
  }
}

enum Side { LEFT = 0; }

service Kit {
  option deprecated = true;
  rpc Grow(Box) returns (stream Box);
  rpc Open(Box)
      returns (Lid) {
    option idempotency_level = NO_SIDE_EFFECTS;
  }
}
`);
  const [path, box, kit] = ['kit/box.proto', 'kit/box.proto::Box', 'kit/box.proto::Kit'];
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', path, path, 'public', '0:0-34:0', null],
      // The package has only the first part of its name.
      ['package', `${path}::kit`, 'kit', 'public', '1:0-1:15', 'package kit.v1'],
      ['use', `${path}::google/protobuf/empty.proto`, 'google/protobuf/empty.proto', 'public', '2:0-2:37',
        'import "google/protobuf/empty.proto"'],
      ['use', `${path}::kit/lid.proto`, 'kit/lid.proto', 'public', '3:0-3:23', "import 'kit/lid.proto'"],
      ['proto_message', box, 'Box', 'public', '7:0-23:1', 'message Box'],
      ['field', `${box}::name`, 'name', 'public', '10:2-10:18', 'string name = 1'],
      // The signature has neither `repeated` nor the options. The map after this field has no node.
      ['field', `${box}::lids`, 'lids', 'public', '11:2-11:51', 'kit.v1.Lid lids = 2'],
      // The fields of a oneof belong to the message.
      ['field', `${box}::left`, 'left', 'public', '14:4-14:19', 'int32 left = 4'],
      ['field', `${box}::right`, 'right', 'public', '15:4-15:18', 'Lid right = 5'],
      ['proto_message', `${box}::Pin`, 'Pin', 'public', '17:2-17:32', 'message Pin'],
      ['field', `${box}::Pin::bent`, 'bent', 'public', '17:16-17:30', 'bool bent = 1'],
      ['enum', `${box}::State`, 'State', 'public', '18:2-22:3', 'enum State'],
      ['enum_variant', `${box}::State::OPEN`, 'OPEN', 'public', '20:4-20:13', 'OPEN = 0'],
      ['enum_variant', `${box}::State::SHUT`, 'SHUT', 'public', '20:14-20:45', 'SHUT = 0x1'],
      // The signature has no sign.
      ['enum_variant', `${box}::State::LOST`, 'LOST', 'public', '21:4-21:14', 'LOST = 1'],
      ['enum', `${path}::Side`, 'Side', 'public', '25:0-25:23', 'enum Side'],
      ['enum_variant', `${path}::Side::LEFT`, 'LEFT', 'public', '25:12-25:21', 'LEFT = 0'],
      ['proto_service', kit, 'Kit', 'public', '27:0-34:1', 'service Kit'],
      ['proto_rpc', `${kit}::Grow`, 'Grow', 'public', '29:2-29:37', 'rpc Grow(Box) returns (stream Box)'],
      // Only the first line of a call is in its signature.
      ['proto_rpc', `${kit}::Open`, 'Open', 'public', '30:2-33:3', 'rpc Open(Box)'],
    ],
    // Edges of one line are in the order of their IDs.
    edges: [
      ['contains', path, `${path}::kit`, 1],
      ['contains', path, `${path}::google/protobuf/empty.proto`, 2],
      ['contains', path, `${path}::kit/lid.proto`, 3],
      ['contains', path, box, 7],
      ['contains', box, `${box}::name`, 10],
      ['contains', box, `${box}::lids`, 11],
      ['contains', box, `${box}::left`, 14],
      ['contains', box, `${box}::right`, 15],
      ['contains', `${box}::Pin`, `${box}::Pin::bent`, 17],
      ['contains', box, `${box}::Pin`, 17],
      ['contains', box, `${box}::State`, 18],
      ['contains', `${box}::State`, `${box}::State::SHUT`, 20],
      ['contains', `${box}::State`, `${box}::State::OPEN`, 20],
      ['contains', `${box}::State`, `${box}::State::LOST`, 21],
      ['contains', `${path}::Side`, `${path}::Side::LEFT`, 25],
      ['contains', path, `${path}::Side`, 25],
      ['contains', path, kit, 27],
      ['contains', kit, `${kit}::Grow`, 29],
      ['contains', kit, `${kit}::Open`, 30],
    ],
  });
});

// The grammar has neither `optional` nor `required`, so it takes them for the type.
test('a field with a label is an error and has the wrong type', async () => {
  const file = await extract('kit.proto',
    'syntax = "proto3";\nmessage Box {\n  optional bool shut = 1;\n  required int32 size = 2;\n}\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.proto', 'kit.proto', 'public', '0:0-4:0', null],
      ['proto_message', 'kit.proto::Box', 'Box', 'public', '1:0-4:1', 'message Box'],
      ['field', 'kit.proto::Box::shut', 'shut', 'public', '2:2-2:25', 'optional shut = 1'],
      ['field', 'kit.proto::Box::int32', 'int32', 'public', '3:2-3:26', 'required int32 = 2'],
    ],
    edges: [
      ['contains', 'kit.proto', 'kit.proto::Box', 1],
      ['contains', 'kit.proto::Box', 'kit.proto::Box::shut', 2],
      ['contains', 'kit.proto::Box', 'kit.proto::Box::int32', 3],
    ],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 3:12'],
  });
});
