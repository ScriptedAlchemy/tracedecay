import { describe, expect, it } from 'vitest';
import { squadHash } from '../layout.ts';
import type { RepositoryEntry } from '../model.ts';
import { estateSlots, folderLandmark } from './estateLayout.ts';

const folder = (path: string, extension: string, files = 10): RepositoryEntry => ({
  path, extension, files, folder: true, changed: 0,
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
    expect(huge!.scale).toBeLessThan(1.2);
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
