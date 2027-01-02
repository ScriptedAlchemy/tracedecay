/** @import { Page } from '@playwright/test' */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * What T3's own screens use, measured in the running app. Everything Bramblewick lays over its world keeps to it.
 * A finger gets capsules at least 44 px high. A status dot is a circle without text.
 */
export const t3Look = {
  families: ['-apple-system', 'system-ui', 'ui-monospace'],
  sizes: [11, 12, 14, 16],
  weights: [400, 500, 600],
  heights: [24, 28, 32],
  corners: [6, 8, 12],
  touchHeight: 44,
};

/**
 * Runs in the page. Reads the computed type, height and corners of everything drawn over the world: each element
 * that holds text of its own, and each control. The canvas is the world and is left out. So is what the user
 * typed or the repository wrote, such as a line of source, because T3 shows those in its code face.
 * `data-look` marks a list row (`row`) or a map pin (`pin`): a button as tall as what it names, not a toolbar control.
 */
export function measureLook() {
  const seen = { families: {}, sizes: {}, weights: {}, heights: {}, corners: {}, uppercase: [], controls: 0, cover: [] };
  const view = innerWidth * innerHeight;
  const name = element => {
    const label = (element.getAttribute('aria-label') ?? element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
    return `${element.tagName.toLowerCase()}${element.classList.length ? '.' + [...element.classList].join('.') : ''} “${label}”`;
  };
  const note = (bag, key, element) => {
    const examples = bag[key] ??= [];
    if (examples.length < 4) examples.push(name(element));
  };
  const round = value => Math.round(value * 100) / 100;
  for (const root of document.querySelectorAll('.td-project-navigation-shell, .td-project-world, .td-squad, .td-loom')) {
    if (root.parentElement?.closest('.td-project-navigation-shell, .td-project-world, .td-squad, .td-loom')) continue;
    for (const element of root.querySelectorAll('*')) {
      if (element.closest('canvas, svg, option') || !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      // Clipped to a pixel for screen readers.
      if (box.width <= 1 && box.height <= 1) continue;
      const style = getComputedStyle(element);
      const control = element.matches('button, select, input:not([type=range], [type=checkbox], [type=radio]), textarea, summary, [role=button]');
      const text = [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
      if (text || control) {
        note(seen.families, style.fontFamily.split(',')[0].trim().replaceAll('"', ''), element);
        note(seen.sizes, round(parseFloat(style.fontSize)), element);
        note(seen.weights, Number(style.fontWeight), element);
        if (style.textTransform === 'uppercase' && text) seen.uppercase.push(name(element));
      }
      // A link in a sentence is as tall as its line.
      const link = style.textDecorationLine.includes('underline') && style.borderTopWidth === '0px';
      if (control && !link && !element.closest('[data-look]') && !element.matches('textarea')) {
        seen.controls++;
        note(seen.heights, round(box.height), element);
      }
      // What hides a tenth of the view or more, so that a picture's largest panels can be named.
      const filled = style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent';
      if (filled && box.width * box.height >= view / 10 && !element.matches('.td-project-world, .td-squad, .td-town, .td-loom, .td-project-navigation-shell'))
        seen.cover.push(`${name(element)} ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`);
      const corner = style.borderTopLeftRadius;
      const drawn = style.borderTopWidth !== '0px' || (style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent')
        || style.backgroundImage !== 'none' || style.boxShadow !== 'none';
      if (drawn && corner !== '0px') {
        // A percentage or a radius past half the height draws a dot or a capsule.
        const pixels = parseFloat(corner);
        const kind = corner.endsWith('%') || pixels >= Math.min(box.width, box.height) / 2
          ? (text || element.childElementCount ? 'capsule' : 'dot') : String(round(pixels));
        note(seen.corners, kind, element);
      }
    }
  }
  // Where each part of the street's overlay lies, to name what a picture shows.
  seen.layout = [...document.querySelectorAll('.td-walk > *, .td-walk-side > *, .td-town-viewport > *, .td-town > *')]
    .filter(element => element.checkVisibility() && element.getBoundingClientRect().width)
    .map(element => {
      const box = element.getBoundingClientRect(), style = getComputedStyle(element);
      return `${name(element)} ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)} ${style.display} ${style.position} ${style.backgroundColor}`;
    });
  return seen;
}

/** The values in `seen` that T3 does not use. */
export function outsideT3(seen, touch) {
  const outside = (bag, allowed) => Object.fromEntries(Object.entries(bag).filter(([key]) => !allowed(key)));
  const problems = {
    families: outside(seen.families, key => t3Look.families.includes(key)),
    sizes: outside(seen.sizes, key => t3Look.sizes.includes(Number(key))),
    weights: outside(seen.weights, key => t3Look.weights.includes(Number(key))),
    heights: outside(seen.heights, key => t3Look.heights.includes(Number(key)) || (touch && Number(key) >= t3Look.touchHeight)),
    corners: outside(seen.corners, key => key === 'dot' || (touch && key === 'capsule') || t3Look.corners.includes(Number(key))),
    ...(seen.uppercase.length && { uppercase: seen.uppercase }),
  };
  return Object.fromEntries(Object.entries(problems).filter(([, value]) => Array.isArray(value) ? value.length : Object.keys(value).length));
}

/**
 * Keeps a picture and the measured look of each state, at each width. With `TD_LOOK_DIR` unset nothing is written.
 * `TD_LOOK_BASELINE=1` records without judging, to show what a revision looked like before a change.
 * @param {Page} page
 * @param {{ touch: boolean, widths: number[], height: number }} options
 */
export function lookRecorder(page, { touch, widths, height }) {
  const directory = process.env.TD_LOOK_DIR && join(process.env.TD_LOOK_DIR, touch ? 'touch' : 'keyboard');
  const judge = process.env.TD_LOOK_BASELINE !== '1';
  const all = { families: new Set(), sizes: new Set(), weights: new Set(), heights: new Set(), corners: new Set(), uppercase: new Set() };
  const states = {};
  const failures = [];
  let most = 0;
  return {
    /** How many controls were in view in a recorded state at a width. */
    controls: (state, width) => states[`${state}-${width}`]?.controls,
    /** Records the state on screen. `settle` runs after each change of width, before the picture. */
    async at(state, settle = async () => {}) {
      for (const width of widths) {
        if (page.viewportSize()?.width !== width) await page.setViewportSize({ width, height });
        await settle();
        // Two frames: one for the layout, one for the world to draw at its new size.
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        const seen = await page.evaluate(measureLook);
        const key = `${state}-${width}`;
        states[key] = seen;
        most = Math.max(most, seen.controls);
        for (const [kind, values] of Object.entries(all))
          for (const value of kind === 'uppercase' ? seen.uppercase : Object.keys(seen[kind])) values.add(value);
        if (directory) {
          await mkdir(directory, { recursive: true });
          await page.screenshot({ path: join(directory, key + '.jpg'), type: 'jpeg', quality: 72 });
        }
        const outside = outsideT3(seen, touch);
        if (Object.keys(outside).length) failures.push({ state: key, outside });
      }
    },
    /** Writes what was measured, and fails if any of it is not T3's. */
    async finish() {
      const sort = values => [...values].sort((a, b) => Number(a) - Number(b) || String(a).localeCompare(String(b)));
      const summary = Object.fromEntries(Object.entries(all).map(([kind, values]) => [kind, sort(values)]));
      console.log('Measured look', touch ? 'touch' : 'keyboard', JSON.stringify({ ...summary, mostControls: most }));
      if (directory) {
        // A journey that reached no state has taken no picture, and still reports what it measured: nothing.
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, 'measures.json'), JSON.stringify({ summary, mostControls: most, states }, null, 1));
      }
      if (judge) assert.deepEqual(failures, [], 'The overlay uses type, heights or corners that T3 does not');
      return summary;
    },
  };
}
