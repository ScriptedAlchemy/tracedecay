// Checks the rule of scripts/check-tool-schemas.mjs. Stock hosts refused or emptied each schema refused here.
// Run: node --test tests/tool_schema_check_test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { schemaProblems } from "../scripts/check-tool-schemas.mjs";

const plain = { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false };

test("a plain object passes, with alternatives inside a property", () => {
  assert.deepEqual(schemaProblems(plain), []);
  assert.deepEqual(schemaProblems({ $schema: "https://json-schema.org/draft/2020-12/schema", ...plain,
    properties: { depth: { anyOf: [{ type: "integer" }, { $ref: "#/$defs/depth" }] } }, $defs: { depth: { type: "integer" } } }), []);
});

test("alternatives and conditions beside the root are refused by name", () => {
  for (const [keyword, value] of Object.entries({
    anyOf: [plain], oneOf: [plain], allOf: [plain], not: {}, if: {}, dependentSchemas: {}, $ref: "#/$defs/a",
  })) assert.deepEqual(schemaProblems({ ...plain, [keyword]: value }), [`its root has ${keyword}`]);
});

test("a root that is not exactly an object is refused", () => {
  const { type: _type, ...untyped } = plain;
  for (const schema of [untyped, { ...plain, type: ["object", "null"] }, { type: "string" }, undefined])
    assert.equal(schemaProblems(schema).length, 1);
});

test("a property name outside the Anthropic character set is refused", () => {
  for (const name of ["a b", "k".repeat(65)])
    assert.equal(schemaProblems({ ...plain, properties: { [name]: {} } }).length, 1);
});
