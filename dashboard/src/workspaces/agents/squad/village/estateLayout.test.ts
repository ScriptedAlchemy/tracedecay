import { describe, expect, it } from 'vitest';
import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import { estateSlots } from '../../../../../scripts/bramblewick-blender/streetPreview.ts';
import { folderLandmark, folderPlan } from './estateLayout.ts';

const folder = (path: string, extension: string, files = 10, changed = 0): RepositoryEntry => ({
  path, extension, files, folder: true, changed,
});

describe('repository estate layout', () => {
  it.each([4, 6])('keeps occupied addresses when a %i-slot map gains, loses, or moves a path', (capacity) => {
    const paths = ['docs', 'crates', 'dashboard', 'plugin'];
    const before = estateSlots(paths, capacity);
    expect(new Set(before.values()).size).toBe(paths.length);
    expect(estateSlots([...paths].reverse(), capacity)).toEqual(before);

    const retained = ['plugin', 'dashboard', 'crates'];
    const removed = estateSlots(retained, capacity, before);
    const target = before.get('crates');
    const arriving = Array.from({ length: 100 }, (_, index) => 'docs/archive-' + index).find(
      (path) => (squadHash(path) >>> 8) % capacity === target,
    )!;
    expect(arriving).toBeDefined();
    const replaced = estateSlots([arriving, ...retained], capacity, removed);
    expect(replaced.has('docs')).toBe(false);
    expect(new Set(replaced.values()).size).toBe(4);
    for (const path of retained) {
      expect(removed.get(path)).toBe(before.get(path));
      expect(replaced.get(path)).toBe(before.get(path));
    }
  });

  it('assigns roles from the nearest named ancestor and falls back to the dominant extension', () => {
    const landmarks = [
      folder('packages/api/src', '.ts'),
      folder('packages/api/tests/fixtures', '.json'),
      folder('packages/api/guidebook', '.md'),
      folder('.github/workflows', '.yml'),
      folder('packages/web/ui', '.svg'),
      folder('packages/api/generated', '.rs'),
    ].map(folderLandmark);

    expect(landmarks.map(({ role }) => role)).toEqual(['source', 'tests', 'docs', 'config', 'assets', 'generated']);
    expect(new Set(landmarks.map(({ label }) => label)).size).toBe(6);
    expect(new Set(landmarks.map(({ style, height }) => style + height)).size).toBe(6);
    expect(folderLandmark(folder('packages/web/docs/assets', '.md')).role).toBe('assets');
    expect(folderLandmark(folder('packages/web/runtime', '.tsx')).style).toBe('glasshouse');
  });

  it('increases same-role footprints with population and caps the largest lots', () => {
    const [one, five, twenty, oneHundred, tenThousand, huge] = [1, 5, 20, 100, 10_000, 10 ** 12]
      .map((files) => folderLandmark(folder('packages/api/src', '.ts', files)));
    expect(five!.scale).toBeGreaterThan(one!.scale);
    expect(twenty!.scale).toBeGreaterThan(five!.scale);
    expect(oneHundred!.scale).toBeGreaterThan(twenty!.scale);
    expect(tenThousand!.scale).toBeGreaterThan(oneHundred!.scale);
    expect(huge!.scale).toBe(tenThousand!.scale);
    expect(huge!.scale).toBeLessThanOrEqual(1);
  });

  it('plans tiers from the tracked file count alone', () => {
    const tiers = [0, 1, 4, 5, 24, 25, 99, 100, 399, 400, 1999, 2000].map((files) => folderPlan(files).tier);
    expect(tiers).toEqual([
      'shed', 'shed', 'shed', 'workshop', 'workshop', 'hall', 'hall', 'complex', 'complex', 'quarter', 'quarter',
      'metropolis',
    ]);
    expect([190, 730, 4146].map((files) => folderPlan(files).floors)).toEqual([[4], [6, 4], [8, 6, 5, 4]]);
    expect(folderLandmark(folder('crates', '.rs', 4146, 95)).plan).toEqual(folderPlan(4146));
    expect(folderLandmark(folder('crates', '.rs', 4146)).plan).toEqual(folderPlan(4146));
  });

  it('never shrinks a plan as a folder grows and stops growing at a fixed limit', () => {
    const measure = (files: number) => {
      const plan = folderPlan(files);
      const { scale } = folderLandmark(folder('crates', '.rs', files));
      return [plan.floors.length, plan.floors[0] ?? 0, plan.annexes, plan.terraces, plan.podium, plan.wings,
        plan.footprint, scale];
    };
    let prior = measure(0);
    for (let files = 1; files < 1e7; files = Math.ceil(files * 1.07)) {
      const next = measure(files);
      next.forEach((value, i) => expect(value, files + ':' + i).toBeGreaterThanOrEqual(prior[i]!));
      prior = next;
    }
    expect(folderPlan(1e7)).toEqual(folderPlan(1e12));
    expect(folderPlan(1e12).floors[0]).toBe(8);
  });

  it('requires literal dots in tool directories and file extensions', () => {
    for (const path of ['xgithub', 'xcargo', 'xconfig', 'avscode']) {
      expect(folderLandmark(folder(path, '.rs')).role).toBe('source');
    }
    for (const extension of ['xmd', 'xyaml', 'xpng']) {
      expect(folderLandmark(folder('packages/tools', extension)).role).toBe('source');
    }
  });
});
