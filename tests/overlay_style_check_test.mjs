// Checks the rule of scripts/check-overlay-style.mjs. Each refusal here was measured in a real run of
// Bramblewick: its own typefaces, fifteen text sizes, nine corners and uppercase labels.
// Run: node --test tests/overlay_style_check_test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import { declarations, paintProblems, styleProblems, tokensFile } from "../scripts/check-overlay-style.mjs";

const sheet = "plugin/t3/src/client.css";
const problems = css => styleProblems(css, sheet).map(problem => problem.replace(/^\S+ /, ""));

test("a rule that takes every value from a token passes", () => {
  assert.deepEqual(problems(`
    .card { font: var(--td-weight-500) var(--td-text-12)/1.4 var(--td-font); border-radius: var(--td-radius-8); }
    .card h3 { font-size: var(--td-text-16); font-weight: var(--td-weight-600); }
    .card code { font-family: var(--td-font-mono); font-size: inherit; }
    .card button { min-height: var(--td-control-28); height: auto; border-radius: var(--td-radius-6); font: inherit; }
    .dot { border-radius: var(--td-radius-dot); }
    .frame { border-radius: var(--td-radius-frame) var(--td-radius-frame) 0 0; }
    .card { height: 17rem; min-height: 3px; }
  `), []);
});

test("a typeface, size, weight or style of its own is refused", () => {
  assert.deepEqual(problems(".a { font-family: Georgia, serif; }"), [".a uses the typeface Georgia, serif"]);
  assert.deepEqual(problems(".a { font-size: 13px; }"), [".a uses the text size 13px"]);
  assert.deepEqual(problems(".a { font-size: .95em; }"), [".a uses the text size .95em"]);
  assert.deepEqual(problems(".a { font-weight: 700; }"), [".a uses the weight 700"]);
  assert.deepEqual(problems(".a { font-weight: bold; }"), [".a uses the weight bold"]);
  assert.deepEqual(problems(".a { font-style: italic; }"), [".a uses the font style italic"]);
  assert.equal(problems(".a { font: 600 17px Georgia, serif; }").length, 1);
  assert.equal(problems(".a { font: italic var(--td-text-12) var(--td-font); }").length, 1);
  assert.deepEqual(problems(".a { font: 550 var(--td-text-12) var(--td-font); }"), [".a uses the weight 550"]);
  // A variable of another name hides its value from this check.
  assert.deepEqual(problems(".a { font-size: var(--own-size); }"), [".a uses the text size var(--own-size)"]);
});

test("uppercase is refused however it is asked for", () => {
  assert.equal(problems(".a { text-transform: uppercase; }").length, 1);
  assert.equal(problems(".a { font-variant: small-caps; }").length, 1);
  assert.deepEqual(problems(".a { text-transform: none; }"), []);
});

test("a corner outside 6, 8 and the frame's 12 is refused, and a capsule belongs to a finger", () => {
  assert.deepEqual(problems(".a { border-radius: 9px; }"), [".a uses the corner 9px"]);
  assert.deepEqual(problems(".a { border-radius: var(--td-radius-8) 2px; }"), [".a uses the corner 2px"]);
  assert.deepEqual(problems(".a { border-top-left-radius: 50%; }"), [".a uses the corner 50%"]);
  assert.deepEqual(problems(".a { border-radius: var(--td-radius-capsule); }"),
    [".a uses a capsule outside a rule for a coarse pointer"]);
  assert.deepEqual(problems("@media (pointer: coarse) { .a { border-radius: var(--td-radius-capsule); } }"), []);
});

test("a control is 24, 28 or 32 high, and 44 only under a finger", () => {
  assert.deepEqual(problems(".bar button { min-height: 38px; }"), [".bar button gives a control the height 38px"]);
  assert.deepEqual(problems(".td-squad-control { block-size: 2.1rem; }"), [".td-squad-control gives a control the height 2.1rem"]);
  assert.deepEqual(problems(".bar :is(select, input) { height: 36px; }"), [".bar :is(select, input) gives a control the height 36px"]);
  assert.deepEqual(problems(".bar summary { min-block-size: var(--td-touch); }"),
    [".bar summary uses the touch height outside a rule for a coarse pointer"]);
  assert.deepEqual(problems(`@container street (width < 546px) { @media (pointer: coarse) {
    .bar summary { min-block-size: var(--td-touch); } } }`), []);
  assert.deepEqual(problems("@media (pointer: coarse) { .bar button { min-height: var(--td-touch) !important; } }"), []);
  assert.equal(problems(".bar button { min-height: 40px !important; }").length, 1);
  // A panel or a list is no control. Neither is a slider or a field of several lines.
  assert.deepEqual(problems(".panel { min-height: 20rem; } .panel ul { height: 8rem; }"), []);
  assert.deepEqual(problems('.bar input[type="range"] { height: 1rem; } .bar textarea { min-height: 4rem; }'), []);
  // A chevron drawn after a header is not the header.
  assert.deepEqual(problems(".bar > summary::after { block-size: 0.375rem; }"), []);
  assert.equal(problems(".bar > summary::after, .bar > summary { block-size: 0.375rem; }").length, 1);
});

test("only the token sheet defines a token, and only with T3's value", () => {
  assert.deepEqual(problems(".a { --td-text-12: 0.75rem; }"), [`.a defines --td-text-12. Tokens belong in ${tokensFile}`]);
  assert.deepEqual(styleProblems(":root { --td-text-12: 0.8rem; --td-radius-8: 0.5rem; }", tokensFile),
    [`${tokensFile}:1 :root gives --td-text-12 the value 0.8rem, not 0.75rem`]);
  assert.deepEqual(styleProblems(':root { --td-font: "IBM Plex Sans", sans-serif; }', tokensFile).length, 1);
  assert.deepEqual(styleProblems(":root { --td-font: var(--font-sans, system-ui, sans-serif); }", tokensFile), []);
});

test("declarations are found inside conditions, past comments, with their line", () => {
  assert.deepEqual(declarations(`/* font-size: 99px; { */
.a,
.b { color: red }
@media (pointer: coarse) {
  @container town (width < 500px) { .c > button { height: 1px; } }
}`), [
    { property: "color", value: "red", selector: ".a, .b", conditions: [], line: 3 },
    { property: "height", value: "1px", selector: ".c > button",
      conditions: ["@media (pointer: coarse)", "@container town (width < 500px)"], line: 5 },
  ]);
});

test("painted text takes its font from the stylesheet", () => {
  const file = "dashboard/src/workspaces/loom/paintWeave.ts";
  assert.equal(paintProblems("ctx.font = '600 13px \"IBM Plex Sans\", sans-serif';", file).length, 1);
  assert.equal(paintProblems("ctx.font = `${size}px Georgia`;", file).length, 1);
  assert.deepEqual(paintProblems("ctx.font = type.title;\nconst font = 12;", file), []);
});
