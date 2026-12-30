const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract, fixture, padded } = require('../support.cjs');

// Stages are modules, ENV and ARG are constants, and EXPOSE and LABEL are fields.
test('test_dockerfile_declarations_by_kind', async () => {
  const file = await fixture('sample.dockerfile');
  assert.deepEqual(file.names('file'), ['sample.dockerfile']);
  assert.deepEqual(file.names('module'), ['builder', 'runtime']);
  assert.deepEqual(file.names('const'), ['APP_VERSION', 'CARGO_HOME', 'APP_PORT', 'LOG_LEVEL']);
  assert.deepEqual(file.names('field'), ['8080', 'maintainer', 'version']);
});

test('test_dockerfile_contains_edges', async () => {
  const file = await fixture('sample.dockerfile');
  assert.deepEqual(file.pairs('contains'), [
    ['sample.dockerfile', 'builder'],
    ['builder', 'APP_VERSION'],
    ['builder', 'CARGO_HOME'],
    ['builder', '8080'],
    ['sample.dockerfile', 'runtime'],
    ['runtime', 'maintainer'],
    ['runtime', 'version'],
    ['runtime', 'APP_PORT'],
    ['runtime', 'LOG_LEVEL'],
  ]);
});

test('test_dockerfile_copy_from_creates_uses_edge', async () => {
  const file = await fixture('sample.dockerfile');
  const builder = file.node('builder', 'module');
  assert.equal(file.edges.filter(edge => edge.kind === 'uses' && edge.target === builder.id).length, 1);
});

test('test_dockerfile_copy_from_numeric_stage_uses_unnamed_stage_node', async () => {
  const file = await extract('Dockerfile', `
FROM alpine
RUN apk add --no-cache curl
FROM scratch
COPY --from=0 /bin/curl /bin/curl
`);
  const stage = file.node('stage0', 'module');
  // The target is the stage, not its base image.
  assert.equal(stage.signature, 'FROM alpine');
  assert.ok(file.edges.some(edge => edge.kind === 'uses' && edge.target === stage.id));
  assert.ok(!file.edges.some(edge => edge.kind === 'uses'
    && file.nodes.some(node => node.id === edge.target && node.kind === 'use' && node.name === 'alpine')));
});

test('test_dockerfile_copy_from_external_image_creates_backed_use_node', async () => {
  const file = await extract('Dockerfile', `
FROM alpine AS runtime
COPY --from=nginx:alpine /etc/nginx/nginx.conf /tmp/nginx.conf
`);
  const image = file.node('nginx:alpine', 'use');
  assert.equal(image.startLine, 2, 'the image is on the line of the COPY');
  assert.ok(file.edges.some(edge => edge.kind === 'uses' && edge.target === image.id));
});

test('copy_resolves_the_latest_alias_and_keeps_earlier_stage_indices', async () => {
  const file = await extract('Dockerfile',
    'FROM one AS build\nFROM two AS build\nFROM scratch\nCOPY --from=build /a /b\nCOPY --from=0 /x /y\n');
  const stage = line => file.all('module').find(node => node.startLine === line).id;
  for (const [line, target] of [[3, 1], [4, 0]]) {
    assert.ok(file.edges.some(edge => edge.kind === 'uses' && edge.source === stage(2) && edge.target === stage(target)
      && edge.line === line), `line ${line}`);
  }
});

test('parsed_walks_preserve_canonical_rows_and_borrow_source', async () => {
  const { source, lines } = padded(' ', 'FROM scratch AS tiny\n');
  const file = await extract('region.dockerfile', source);
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'region.dockerfile', 'region.dockerfile', 'public', `0:0-${lines}:0`, null],
      ['module', 'region.dockerfile::tiny', 'tiny', 'public', `${lines}:0-${lines}:20`, 'FROM scratch AS tiny'],
    ],
    edges: [['contains', 'region.dockerfile', 'region.dockerfile::tiny', lines]],
  });
  file.assertBorrowed();
});

// Every row that a small file has.
test('a file of every instruction has these rows and no others', async () => {
  const file = await extract('Dockerfile', `# syntax=docker/dockerfile:1
ARG BASE=alpine:3
FROM \${BASE} AS build
ARG TOKEN
ENV HOME=/kit PATH="/kit/bin" # Two.
ENV OLD style
LABEL kit.name="box" kit.size=8
EXPOSE 80 443/tcp
RUN --mount=from=build,target=/x true
FROM build
COPY --chown=me:me --from=0 /a \\
  /b
COPY --from=nginx:1 /c /d
COPY --from=last /e /f
COPY plain /p
FROM --platform=linux/amd64 scratch as last
COPY --from=1 /i /j
COPY --from=Build /k /l
CMD ["kit"]
`);
  const [path, build, last] = ['Dockerfile', 'Dockerfile::build', 'Dockerfile::last'];
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', path, path, 'public', '0:0-18:0', null],
      // An argument before the first stage belongs to the file.
      ['const', `${path}::BASE`, 'BASE', 'public', '1:0-1:17', 'ARG BASE=alpine:3'],
      // A stage has the span of its FROM only.
      ['module', build, 'build', 'public', '2:0-2:21', 'FROM ${BASE} AS build'],
      ['const', `${build}::TOKEN`, 'TOKEN', 'public', '3:0-3:9', 'ARG TOKEN'],
      ['const', `${build}::HOME`, 'HOME', 'public', '4:4-4:13', 'ENV HOME=/kit'],
      ['const', `${build}::PATH`, 'PATH', 'public', '4:14-4:29', 'ENV PATH="/kit/bin"'],
      ['const', `${build}::OLD`, 'OLD', 'public', '5:4-5:13', 'ENV OLD style'],
      ['field', `${build}::kit.name`, 'kit.name', 'public', '6:6-6:20', 'LABEL kit.name="box"'],
      ['field', `${build}::kit.size`, 'kit.size', 'public', '6:21-6:31', 'LABEL kit.size=8'],
      ['field', `${build}::80`, '80', 'public', '7:7-7:9', 'EXPOSE 80 443/tcp'],
      ['field', `${build}::443/tcp`, '443/tcp', 'public', '7:10-7:17', 'EXPOSE 80 443/tcp'],
      ['module', `${path}::stage1`, 'stage1', 'public', '9:0-9:10', 'FROM build'],
      // What is no earlier stage is an image, and that includes a stage below and one in other letters.
      ['use', `${path}::stage1::nginx:1`, 'nginx:1', 'public', '12:0-12:25', 'COPY --from=nginx:1 /c /d'],
      ['use', `${path}::stage1::last`, 'last', 'public', '13:0-13:22', 'COPY --from=last /e /f'],
      ['module', last, 'last', 'public', '15:0-15:43', 'FROM --platform=linux/amd64 scratch as last'],
      ['use', `${last}::Build`, 'Build', 'public', '17:0-17:23', 'COPY --from=Build /k /l'],
    ],
    // Edges of one line are in the order of their IDs. Only a COPY uses a stage: a FROM and a mount do not.
    edges: [
      ['contains', path, `${path}::BASE`, 1],
      ['contains', path, build, 2],
      ['contains', build, `${build}::TOKEN`, 3],
      ['contains', build, `${build}::PATH`, 4],
      ['contains', build, `${build}::HOME`, 4],
      ['contains', build, `${build}::OLD`, 5],
      ['contains', build, `${build}::kit.size`, 6],
      ['contains', build, `${build}::kit.name`, 6],
      ['contains', build, `${build}::443/tcp`, 7],
      ['contains', build, `${build}::80`, 7],
      ['contains', path, `${path}::stage1`, 9],
      ['uses', `${path}::stage1`, build, 10],
      // An image has this edge and none that contains it.
      ['uses', `${path}::stage1`, `${path}::stage1::nginx:1`, 12],
      ['uses', `${path}::stage1`, `${path}::stage1::last`, 13],
      ['contains', path, last, 15],
      ['uses', last, `${path}::stage1`, 16],
      ['uses', last, `${last}::Build`, 17],
    ],
  });
});

test('a file with an error keeps the instructions before it', async () => {
  const file = await extract('kit.dockerfile', 'FROM alpine AS box\nFRM lid\nARG PIN\n');
  assert.deepEqual(file.everything(), {
    nodes: [
      ['file', 'kit.dockerfile', 'kit.dockerfile', 'public', '0:0-2:0', null],
      ['module', 'kit.dockerfile::box', 'box', 'public', '0:0-0:18', 'FROM alpine AS box'],
    ],
    edges: [['contains', 'kit.dockerfile', 'kit.dockerfile::box', 0]],
    lost: ['retained parse incomplete: [SyntaxErrors]; first Error at 2:1'],
  });
});
