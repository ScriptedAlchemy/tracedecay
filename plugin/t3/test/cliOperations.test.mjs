import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeOperations, operations, options, usageText } from '../src/core/cliOperations.ts';
import { deadlineMs } from '../src/core/deadline.ts';
import { ImpactQuery } from '../src/core/impact.ts';
import { ProjectCodeQuery } from '../src/core/projectCode.ts';
import { standaloneSurveyInput } from '../src/core/survey.ts';
import { decisionRequest } from '../src/standaloneDecisions.ts';
import { standaloneHistoryRequest } from '../src/standaloneHistory.ts';
import { AutomationRequest } from '../src/automation/control.ts';

const retired = ['tracedecay_impact', 'tracedecay_test_map', 'tracedecay_source_body', 'tracedecay_find_exact_symbol'];
const byName = Object.fromEntries(operations.map(operation => [operation.name, operation]));

test('the registry names every standalone operation once with its input', () => {
  assert.deepEqual(operations.map(({ name }) => name),
    ['file-impact', 'project-code', 'source', 'source-range', 'survey', 'decisions', 'conversation', 'hook', 'adopt-history', 'stored-credentials', 'automation', 'mcp', 'dashboard', 'lsp']);
  assert.equal(byName.automation.input, AutomationRequest);
  for (const flag of ['automation-store', 'automation-output', 'automation-config'])
    assert.deepEqual(options.find(option => option.name === flag).appliesTo, ['automation']);
  assert.equal(byName['file-impact'].flag, null);
  assert.equal(byName['file-impact'].inputFrom, 'positional');
  assert.equal(byName['file-impact'].input, ImpactQuery);
  assert.equal(byName['project-code'].input, ProjectCodeQuery);
  assert.equal(byName.survey.input, standaloneSurveyInput);
  assert.notEqual(byName.source.input, null);
  assert.equal(byName.conversation.inputFrom, 'stdin');
  assert.equal(byName.conversation.input, standaloneHistoryRequest);
  assert.equal(byName.decisions.inputFrom, 'argument');
  assert.equal(byName.decisions.input, decisionRequest);
  for (const name of ['adopt-history', 'mcp', 'dashboard', 'lsp']) assert.equal(byName[name].input, null);
  assert.deepEqual(options.find(option => option.name === 'history').appliesTo,
    ['file-impact', 'decisions', 'conversation', 'hook', 'adopt-history', 'stored-credentials', 'automation', 'mcp', 'dashboard']);
  for (const operation of operations.filter(({ flag }) => flag !== null))
    assert.equal(operation.flag, `--${operation.name}`);

  const deadline = options.find(({ name }) => name === 'deadline-ms');
  assert.equal(deadline.flag, '--deadline-ms');
  assert.equal(deadline.value, deadlineMs);
  assert.deepEqual(deadline.appliesTo, ['file-impact', 'project-code', 'source', 'source-range', 'survey', 'automation', 'mcp', 'dashboard', 'lsp']);
  for (const option of options.filter(({ appliesTo }) => appliesTo !== 'all'))
    for (const name of option.appliesTo) assert.ok(byName[name], `${option.flag} applies to unknown ${name}`);
});

test('each retired Rust route is replaced by exactly one operation and named nowhere else', () => {
  assert.deepEqual(byName['project-code'].replaces, ['tracedecay_impact', 'tracedecay_test_map']);
  assert.deepEqual(byName.source.replaces, ['tracedecay_find_exact_symbol', 'tracedecay_source_body']);
  const replaced = operations.flatMap(({ replaces }) => replaces);
  assert.deepEqual([...replaced].sort(), [...retired].sort());

  const { operations: described, options: describedOptions } = describeOperations();
  const outside = JSON.stringify([described.map(({ replaces, ...rest }) => rest), describedOptions, usageText()]);
  for (const route of retired) assert.ok(!outside.includes(route), `${route} appears outside replaces`);
});

test('file impact and node-depth impact are described as different operations', () => {
  const file = byName['file-impact'].summary;
  const project = byName['project-code'].summary;
  for (const part of ['symbols', 'direct callers', 'tests', 'saved decisions']) assert.match(file, new RegExp(part));
  assert.match(file, /not node-depth impact/);
  assert.match(file, /--project-code/);
  assert.match(project, /"impact" walks the callers of one symbol to a depth/);
  assert.match(project, /"tests"/);
  assert.doesNotMatch(project, /saved decisions/);
  assert.match(byName['file-impact'].usage, /^<checkout> <file> \[symbol\]$/);
});

test('flags are distinct across operations and options', () => {
  const flags = [...operations.map(({ flag }) => flag).filter(flag => flag !== null), ...options.map(({ flag }) => flag)];
  assert.equal(new Set(flags).size, flags.length, flags.join(' '));
  assert.equal(new Set(operations.map(({ name }) => name)).size, operations.length);
  for (const flag of flags) assert.match(flag, /^--[a-z][a-z-]*$/);
});

test('usage text mentions every flag and the positional form', () => {
  const text = usageText();
  for (const { flag } of [...operations.filter(({ flag }) => flag !== null), ...options])
    assert.match(text, new RegExp(`(^|\\s)${flag}(\\s|$)`, 'm'), `${flag} missing from usage`);
  assert.ok(text.includes('<checkout> <file> [symbol]'));
  for (const { summary } of operations) assert.ok(text.includes(summary));
});

test('the discovery document lists the registry in order with JSON Schemas for typed inputs', () => {
  const document = describeOperations();
  assert.equal(document.format, 1);
  assert.deepEqual(document.operations.map(({ name, flag }) => [name, flag]), operations.map(({ name, flag }) => [name, flag]));
  for (const [index, { input }] of operations.entries()) {
    const schema = document.operations[index].inputSchema;
    if (input === null) assert.equal(schema, null);
    else assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  }
  const deadline = document.options.find(({ name }) => name === 'deadline-ms').valueSchema;
  assert.equal(deadline.type, 'integer');
  assert.equal(deadline.minimum ?? deadline.exclusiveMinimum + 1, 1);
  assert.equal(deadline.maximum, 600_000);
});
