#!/usr/bin/env node
// Everything Bramblewick lays over its world must read like T3's own screens: one typeface, four text
// sizes, three weights, three control heights and three corners. The allowed values are the tokens of
// dashboard/src/workspaces/agents/squad/tokens.css. This check refuses any other value in the CSS of
// the overlay and the Loom, and any lettering the Loom paints outside its stylesheet.
// Lettering drawn into the village itself (signs, gate boards) is the world and is not checked.
// Run: node scripts/check-overlay-style.mjs

import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const tokensFile = "dashboard/src/workspaces/agents/squad/tokens.css";
export const styleSheets = [
  "dashboard/src/workspaces/agents/squad/**/*.css",
  "dashboard/src/workspaces/loom/**/*.css",
  "plugin/t3/src/**/*.css",
];
/** The Loom paints its own text. It takes the typeface and sizes from its stylesheet. */
export const paintedText = ["dashboard/src/workspaces/loom/**/*.ts", "plugin/t3/src/loom/**/*.{ts,tsx}"];

/** What each token may be. T3's screens use exactly these. */
export const allowed = {
  text: { "--td-text-11": "0.6875rem", "--td-text-12": "0.75rem", "--td-text-14": "0.875rem", "--td-text-16": "1rem" },
  weight: { "--td-weight-400": "400", "--td-weight-500": "500", "--td-weight-600": "600" },
  control: { "--td-control-24": "1.5rem", "--td-control-28": "1.75rem", "--td-control-32": "2rem" },
  // A finger needs 44 px. Only a rule for a coarse pointer may use it, as a capsule.
  touch: { "--td-touch": "2.75rem" },
  radius: { "--td-radius-6": "0.375rem", "--td-radius-8": "0.5rem", "--td-radius-frame": "0.75rem" },
  capsule: { "--td-radius-capsule": "9999px" },
  // A status dot is a circle. It holds no text.
  dot: { "--td-radius-dot": "50%" },
  family: { "--td-font": /^var\(--font-sans,/, "--td-font-mono": /^var\(--font-mono,/ },
};

const tokenOf = value => /^var\((--td-[\w-]+)\)$/.exec(value.trim())?.[1];
const keywords = new Set(["inherit", "initial", "unset", "revert", "normal", "0", "none"]);
// A control with one line of text. A slider, a tick box and a field of several lines have no such height.
const controls = /(?:^|[\s>+~(,])(?:button|select|input|summary)\b|-control\b|\[role=["']?button/;
const unsized = /input\[type=["']?(?:range|checkbox|radio)["']?\]/g;
const sizing = new Set(["height", "min-height", "block-size", "min-block-size"]);
/** Whether any selector of the list ends at a control itself. A mark drawn before or after one is not it. */
const isControl = selector => selector.replace(unsized, "").split(",")
  .some(part => !/::[\w-]+\s*$/.test(part) && controls.test(part));
const fluid = /^(?:auto|fit-content|max-content|min-content|100%|0)$/;

/** Splits a stylesheet into its declarations, each with its selector and the conditions around it. */
export function declarations(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, " "));
  const found = [];
  const open = [];
  let start = 0;
  let line = 1;
  const lineAt = index => {
    for (let at = start; at < index; at++) if (text[at] === "\n") line++;
    return line;
  };
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character !== "{" && character !== "}" && character !== ";") continue;
    const chunk = text.slice(start, index);
    const at = lineAt(index);
    start = index + 1;
    if (character === "{") {
      open.push(chunk.trim().replace(/\s+/g, " "));
      continue;
    }
    const colon = chunk.indexOf(":");
    if (chunk.trim() && colon > 0 && open.length) {
      const conditions = open.filter(name => name.startsWith("@"));
      found.push({
        property: chunk.slice(0, colon).trim().toLowerCase(),
        value: chunk.slice(colon + 1).trim().replace(/\s+/g, " ").replace(/ ?!important$/i, ""),
        selector: open.findLast(name => !name.startsWith("@")) ?? "", conditions, line: at,
      });
    }
    if (character === "}") open.pop();
  }
  return found;
}

function fontProblems(value) {
  // `font: inherit` and the like.
  if (keywords.has(value)) return [];
  // weight size[/line-height] family, each a token. A style such as italic is not among them.
  const match = /^(?:(\S+) )?(var\(--td-text-\d+\))(?:\/(\S+))? (var\(--td-font(?:-mono)?\))$/.exec(value);
  if (!match) return ["sets a font outside the tokens: write `font: var(--td-weight-…) var(--td-text-…)/line var(--td-font)`"];
  return match[1] === undefined || tokenOf(match[1]) in allowed.weight ? [] : [`uses the weight ${match[1]}`];
}

/** The problems of one stylesheet. `file` decides whether it is the token sheet. */
export function styleProblems(css, file) {
  const problems = [];
  const isTokens = file === tokensFile;
  for (const { property, value, selector, conditions, line } of declarations(css)) {
    const say = message => problems.push(`${file}:${line} ${selector || "(no selector)"} ${message}`);
    const coarse = conditions.some(condition => /pointer:\s*coarse/.test(condition));
    const token = tokenOf(value);
    if (property.startsWith("--td-")) {
      if (!isTokens) say(`defines ${property}. Tokens belong in ${tokensFile}`);
      const kind = Object.values(allowed).find(group => property in group);
      const want = kind?.[property];
      if (want !== undefined && !(want instanceof RegExp ? want.test(value) : want === value))
        say(`gives ${property} the value ${value}, not ${want}`);
      continue;
    }
    if (property === "font-size") {
      if (!keywords.has(value) && !(token in allowed.text)) say(`uses the text size ${value}`);
    } else if (property === "font-weight") {
      if (!keywords.has(value) && !(token in allowed.weight)) say(`uses the weight ${value}`);
    } else if (property === "font-family") {
      if (!keywords.has(value) && !(token in allowed.family)) say(`uses the typeface ${value}`);
    } else if (property === "font") {
      for (const problem of fontProblems(value)) say(problem);
    } else if (property === "font-style") {
      if (!keywords.has(value)) say(`uses the font style ${value}`);
    } else if (property === "text-transform") {
      if (!keywords.has(value)) say(`transforms its text to ${value}. T3 writes sentence case`);
    } else if (property === "font-variant" || property === "font-variant-caps") {
      if (/caps/.test(value)) say(`uses ${value}. T3 writes sentence case`);
    } else if (/^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/.test(property)) {
      for (const part of value.split(/[\s/]+/)) {
        const name = tokenOf(part);
        if (keywords.has(part) || name in allowed.radius || name in allowed.dot) continue;
        if (name in allowed.capsule && coarse) continue;
        say(name in allowed.capsule ? "uses a capsule outside a rule for a coarse pointer" : `uses the corner ${part}`);
      }
    } else if (sizing.has(property) && isControl(selector)) {
      if (fluid.test(value) || keywords.has(value) || token in allowed.control) continue;
      if (token in allowed.touch && coarse) continue;
      say(token in allowed.touch ? "uses the touch height outside a rule for a coarse pointer"
        : `gives a control the height ${value}`);
    }
  }
  return problems;
}

/** Text that a script paints must take its typeface and size from the stylesheet. */
export function paintProblems(source, file) {
  const problems = [];
  source.split("\n").forEach((text, index) => {
    if (/\.font\s*=/.test(text) && /\d(?:px|pt|rem|em)\b|serif|monospace|["'`][^"'`]*\b(?:Plex|Georgia|Inter|Arial|Menlo)\b/.test(text))
      problems.push(`${file}:${index + 1} paints text in a font of its own. Read it from the canvas's computed style`);
  });
  return problems;
}

export function checkRepository(root) {
  const find = patterns => patterns.flatMap(pattern => globSync(pattern, { cwd: root })).map(path => path.replaceAll("\\", "/"))
    .filter(path => !/\.(?:test|bench)\.[cm]?tsx?$/.test(path)).sort();
  const read = path => readFileSync(resolve(root, path), "utf8");
  const sheets = find(styleSheets);
  const problems = [];
  if (!sheets.includes(tokensFile)) problems.push(`${tokensFile} is missing`);
  else {
    const defined = new Set(declarations(read(tokensFile)).map(({ property }) => property));
    for (const name of Object.values(allowed).flatMap(Object.keys))
      if (!defined.has(name)) problems.push(`${tokensFile} does not define ${name}`);
  }
  for (const path of sheets) problems.push(...styleProblems(read(path), path));
  for (const path of find(paintedText)) problems.push(...paintProblems(read(path), path));
  return { problems, sheets };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, sheets } = checkRepository(resolve(fileURLToPath(import.meta.url), "../.."));
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error(`check-overlay-style: ${problems.length} values outside T3's type, sizes and corners`);
    process.exit(1);
  }
  console.log(`check-overlay-style: ${sheets.length} stylesheets keep to the tokens of ${tokensFile}`);
}
