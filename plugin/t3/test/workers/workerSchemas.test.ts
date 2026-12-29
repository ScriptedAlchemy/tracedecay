import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, rs, type TestContext } from '@rstest/core';
import * as Schema from "effect/Schema";
import { bundleWorker } from "../../bundleWorker.mjs";
import { createReader } from "../../engine.mjs";
import { ProjectCodeQuery, ProjectCodeQueryResult } from "../../src/core/projectCode.ts";
import { queryFrameBytes, queryResultBytes } from "../../src/core/queryFrame.ts";
import {
  Places,
  RepositoryGraph,
  Survey,
  graphInput,
  maxProgramBytes,
  placeSliceBytes,
  placesInputFor,
  surveyInput,
} from "../../src/core/survey.ts";
import { nativeAddon } from "../engineResources.mjs";

const environmentId = "worker-schema-fixture";
const path = "fixture.ts";
const survey = { directory: "", offset: 0, branches: false };
const invalidInput = { state: "unavailable", cause: "invalid-input", retryable: false };
const decode = <Result>(schema: Schema.ConstraintDecoder<Result>) => Schema.decodeUnknownSync(schema, { onExcessProperty: "error" });
const fitsFrame = (value: unknown) =>
  assert.ok(
    Buffer.byteLength(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, value })) <= queryFrameBytes,
  );

async function fixture(t: TestContext, open = createReader) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "td-worker-schemas-")));
  let reader: ReturnType<typeof createReader> | undefined;
  t.onTestFinished(async () => {
    reader?.close();
    await rm(root, { recursive: true, force: true });
  });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );
  git("init", "-q", "-b", "main");
  await writeFile(join(root, path), "export function garden() { return 1; }");
  git("add", path);
  git("commit", "-qm", "fixture");
  const opened = reader = open({ workspaceRoot: root, projectId: "schema-fixture" }, nativeAddon);
  const query = (operation: string, input: object): Promise<unknown> =>
    opened.query(null, {
      [operation]: operation === "projectCode" ? input : { ...input, environmentId },
    });
  const page = decode(Survey)(await query("survey", survey));
  return { query, page, address: { checkoutId: page.checkoutId, head: page.head } };
}

test("public inputs and the native worker agree on survey, graph, places and code query shapes", async (t) => {
  const { query, page, address } = await fixture(t);
  const pageQuery = { ...address, path };
  const first = decode(Places)(await query("worldPlaces", pageQuery));
  assert.equal(first.state, "page");
  const graphQuery = { ...address, paths: [path] };
  const searchQuery = { ...address, search: "garden" };
  const selector = { name: "garden", filePath: path };
  const codeQuery = { operation: "symbols", ...selector };
  const byteLongPath = "é".repeat(180) + ".ts";
  const schemaCase = <Result>(
    schema: Schema.ConstraintDecoder<unknown>, operation: string, result: Schema.ConstraintDecoder<Result>,
    valid: object, verify: (reply: Result) => void, invalid: object[],
  ) => async () => {
    const input = decode(schema);
    assert.deepEqual(input(valid), valid);
    const reply = await query(operation, valid);
    fitsFrame(reply);
    verify(decode(result)(reply));
    for (const rejected of [...invalid, { ...valid, unexpected: true }]) {
      assert.throws(() => input(rejected), JSON.stringify(rejected));
      assert.deepEqual(await query(operation, rejected), invalidInput, JSON.stringify(rejected));
    }
  };
  const cases = [
    schemaCase(
      surveyInput,
      "survey",
      Survey,
      { ...survey, locate: path },
      (reply) => assert.equal(reply.entries[0]?.path, path),
      [
        { ...survey, offset: -1 },
        { ...survey, directory: byteLongPath },
        { ...survey, locate: path, search: "garden" },
        { ...survey, locate: path, offset: 12 },
      ],
    ),
    schemaCase(
      graphInput,
      "worldGraph",
      RepositoryGraph,
      graphQuery,
      (reply) => assert.equal(reply.state, "partial"),
      [
        { ...graphQuery, paths: [] },
        { ...graphQuery, head: "bad" },
        { ...graphQuery, paths: ["../fixture.ts"] },
      ],
    ),
    schemaCase(
      placesInputFor({}),
      "worldPlaces",
      Places,
      searchQuery,
      (reply) => {
        assert.equal(reply.state, "search");
        assert.equal(reply.hits[0]?.name, "garden");
      },
      [
        { ...searchQuery, search: " garden" },
        { ...searchQuery, search: "gar" + String.fromCharCode(10) + "den" },
        { ...searchQuery, search: "gar" + String.fromCharCode(0) + "den" },
        { ...searchQuery, path },
        { ...searchQuery, digest: first.generation },
        { ...searchQuery, offset: -1 },
        { ...pageQuery, offset: placeSliceBytes },
        { ...pageQuery, generation: first.generation },
        { ...pageQuery, generation: first.generation, offset: 1 },
        {
          ...pageQuery,
          generation: first.generation,
          offset: Math.ceil(maxProgramBytes / placeSliceBytes) * placeSliceBytes,
        },
      ],
    ),
    schemaCase(
      ProjectCodeQuery,
      "projectCode",
      ProjectCodeQueryResult,
      codeQuery,
      (reply) => assert.equal(reply.nodes[0]?.name, "garden"),
      [
        { operation: "symbols" },
        { ...codeQuery, limit: 201 },
        { ...codeQuery, filePath: byteLongPath },
        { operation: "affected", filePath: path, lineRanges: [{ start: 2, end: 1 }] },
        { operation: "references", symbol: selector, depth: 1 },
        { operation: "status", filePath: path },
      ],
    ),
  ];
  for (const verify of cases) await verify();
  assert.equal(page.baseline, "main");
  const emptySearch = decode(Places)(await query("worldPlaces", { ...searchQuery, offset: 1 }));
  assert.equal(emptySearch.state, "search");
  assert.deepEqual(emptySearch.hits, []);
  assert.equal(
    decode(Places)(await query("worldPlaces", { ...pageQuery, offset: 0 })).state,
    "page",
  );
  assert.equal(
    decode(Places)(await query("worldPlaces", { ...pageQuery, head: null })).state,
    "stale",
  );
});

test("public response schemas enforce query byte limits and invariants on native replies", async (t) => {
  const { query, page, address } = await fixture(t);
  const graph = decode(RepositoryGraph)(await query("worldGraph", { ...address, paths: [path] }));
  const place = decode(Places)(await query("worldPlaces", { ...address, path }));
  const search = decode(Places)(await query("worldPlaces", { ...address, search: "garden" }));
  const code = decode(ProjectCodeQueryResult)(await query("projectCode", { operation: "status" }));
  assert.ok(graph.nodes.length > 0);
  assert.equal(place.state, "page");
  assert.equal(search.state, "search");

  const longText = "é".repeat(2048);
  const large: [Schema.ConstraintDecoder<unknown>, object][] = [
    [Survey, { ...page, branch: longText.repeat(16) }],
    [
      RepositoryGraph,
      {
        ...graph,
        nodes: Array.from({ length: 17 }, (_, i) => ({
          ...graph.nodes[0],
          id: String(i).padStart(2, "0") + longText.slice(2),
        })),
        edges: [],
      },
    ],
    [Places, { ...search, limitations: Array(17).fill(longText) }],
    [
      ProjectCodeQueryResult,
      { ...code, coverage: { ...code.coverage, limitations: Array(16).fill(longText) } },
    ],
  ];
  for (const [schema, result] of large) {
    const json = JSON.stringify(result);
    assert.ok(json.length < queryResultBytes && Buffer.byteLength(json) > queryResultBytes);
    assert.throws(() => decode(schema)(result), /query response byte limit/);
  }

  assert.throws(() => decode(Survey)({ ...page, checkoutId: "not-a-checkout-id" }));
  assert.throws(() => decode(Survey)({ ...page, tips: [{ ...page.tips[0], checkoutId: "bad" }] }));
  assert.throws(() => decode(Survey)({ ...page, head: "bad" }));
  assert.throws(() => decode(Survey)({ ...page, total: 0 }), /surveyed total/);
  assert.throws(
    () => decode(RepositoryGraph)({ ...graph, state: "stale" }),
    /cannot carry a generation/,
  );
  assert.throws(
    () =>
      decode(RepositoryGraph)({
        ...graph,
        edges: [
          {
            id: "missing",
            source: graph.nodes[0]!.id,
            target: "missing",
            kind: "calls",
            authority: "syntax_exact",
          },
        ],
      }),
    /connect nodes present/,
  );
  for (const bad of [
    { data: "****" },
    { offset: 1 },
    { next: placeSliceBytes },
    {
      offset: Math.floor(maxProgramBytes / placeSliceBytes) * placeSliceBytes,
      data: "AAAA".repeat(placeSliceBytes / 3),
    },
  ]) {
    assert.throws(() => decode(Places)({ ...place, ...bad }));
  }
  assert.throws(
    () => decode(Places)({ ...search, hits: [], next: 0 }),
    /advance past the returned hits/,
  );
  assert.throws(
    () => decode(ProjectCodeQueryResult)({ ...code, operation: "path" }),
    /Path search details/,
  );
  assert.throws(
    () =>
      decode(ProjectCodeQueryResult)({ ...code, coverage: { ...code.coverage, state: "stale" } }),
    /must agree/,
  );
});

test("the worker withholds a native result that violates its public schema", async (t) => {
  const { query } = await fixture(t);
  const input = { operation: "symbols", name: "garden", filePath: path };
  const valid = decode(ProjectCodeQueryResult)(await query("projectCode", input));
  assert.equal(valid.nodes[0]?.name, "garden");

  const { CodeEngine }: { CodeEngine: { prototype: {
    selectProjectCodeV1(...args: unknown[]): Promise<{ summary: { nodes: number } }>;
  } } } = createRequire(import.meta.url)(nativeAddon);
  const select = CodeEngine.prototype.selectProjectCodeV1;
  const damaged = rs.spyOn(CodeEngine.prototype, "selectProjectCodeV1").mockImplementation(async function (this: typeof CodeEngine.prototype, ...args) {
      const result = await select.apply(this, args);
      result.summary.nodes = -1;
      return result;
    },
  );
  assert.throws(() =>
    decode(ProjectCodeQueryResult)({ ...valid, stats: { ...valid.stats, nodes: -1 } }),
  );
  assert.deepEqual(await query("projectCode", input), {state: "unavailable", cause: "internal", retryable: false});
  assert.equal(damaged.mock.calls.length, 1);
});

test("the self-contained portable bundle applies the same schemas with the native addon", async (t) => {
  const stage = await realpath(await mkdtemp(join(tmpdir(), "td-worker-schema-bundle-")));
  t.onTestFinished(() => rm(stage, { recursive: true, force: true }));
  const bundled = join(stage, "engine.mjs");
  await writeFile(bundled, await bundleWorker());
  const { query, address } = await fixture(t, (await import(bundled)).createReader);
  const code = await query("projectCode", { operation: "status" });
  assert.equal(decode(ProjectCodeQueryResult)(code).operation, "status");
  assert.deepEqual(await query("projectCode", { operation: "status", limit: 100 }), invalidInput);
  const place = await query("worldPlaces", { ...address, path });
  assert.equal(decode(Places)(place).state, "page");
  fitsFrame(place);
  assert.deepEqual(
    await query("worldPlaces", { ...address, path, offset: placeSliceBytes }),
    invalidInput,
  );
});

test("a native exception reports only the operation and a safe cause", async t => {
  const { query } = await fixture(t);
  const { CodeEngine } = createRequire(import.meta.url)(nativeAddon);
  const log = rs.spyOn(console, "error").mockImplementation(() => {});
  const select = rs.spyOn(CodeEngine.prototype, "selectProjectCodeV1").mockImplementationOnce(() => {
    throw Object.assign(new TypeError("private source at /private/repo/file.ts"), { code: "/secret" });
  });
  try {
    assert.deepEqual(await query("projectCode", { operation: "symbols", filePath: path }),
      { state: "unavailable", cause: "internal", retryable: false });
    assert.deepEqual(log.mock.calls, [["TraceDecay worker failed", "code", "TypeError"]]);
  } finally {
    select.mockRestore();
    log.mockRestore();
  }
});
