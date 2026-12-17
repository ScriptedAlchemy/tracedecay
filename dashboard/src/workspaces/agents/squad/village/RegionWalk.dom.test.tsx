import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ProjectTravel, ProjectWork, RepositorySurvey } from '../model.ts';
import { surveySize } from './coastalDistrict.ts';
import { useRegionWalk } from './RegionWalk.tsx';

const away = { id: 'away', label: 'Away', group: 'Projects' };
const other = { id: 'other', label: 'Other', group: 'Projects' };

function survey(paths: readonly string[], partial = false): RepositorySurvey {
  const entries = paths.map(path => ({ path, folder: false, files: 1, changed: 0, extension: '.ts' }));
  return { checkoutId: 'checkout', branch: 'main', head: 'head', baseline: null, shallow: false, count: entries.length,
    total: entries.length, partial, observedAt: 1, tips: [], largest: [], changes: [], entries };
}

function mount(read: (id: string) => Promise<RepositorySurvey>) {
  const readPlaces = vi.fn() as unknown as NonNullable<ProjectWork['readPlaces']>;
  const travel: ProjectTravel = {
    title: 'Projects', picker: null, places: [away, other], readRegion: id => read(id), regionPlaces: () => readPlaces,
  };
  const { result } = renderHook(() => useRegionWalk('scope', travel, 1));
  const doors = (id: string) => result.current.sites.flatMap(site =>
    site.region?.project.id === id ? [site.region.entry.path] : []);
  const readers = (id: string) => [...result.current.directories.values()].filter(door =>
    door.site.region?.project.id === id && door.read === readPlaces).length;
  return { result, doors, readers, enter: (place = away) => act(() => result.current.enter(place)) };
}

it('withdraws a visited project’s doors and readers when its survey becomes empty', async () => {
  let paths = ['a.ts', 'b.ts'];
  const { result, doors, readers, enter } = mount(async id => survey(id === away.id ? paths : ['kept.ts']));
  await enter(other);
  await enter();
  expect(doors(away.id)).toEqual(['a.ts', 'b.ts']);
  expect(readers(away.id)).toBe(2);

  paths = [];
  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(readers(away.id)).toBe(0);
  expect(result.current.course).toBeUndefined();
  expect(result.current.notice).toBe('Directory changed. Re-enter the project to refresh its streets.');
  expect(doors(other.id)).toEqual(['kept.ts']);
  expect(readers(other.id)).toBe(1);

  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(result.current.notice).toBe('No surveyed doors here.');
});

it('withdraws a visited project after a failed re-read and restores it from the next survey', async () => {
  let refuse = false;
  const { result, doors, readers, enter } = mount(async id => {
    if (refuse && id === away.id) throw new Error('refused');
    return survey(id === away.id ? ['a.ts'] : ['kept.ts']);
  });
  await enter(other);
  await enter();
  refuse = true;
  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(readers(away.id)).toBe(0);
  expect(result.current.course).toBeUndefined();
  expect(result.current.notice).toBe('Project streets unavailable. Try again.');
  expect(doors(other.id)).toEqual(['kept.ts']);

  refuse = false;
  await enter();
  expect(doors(away.id)).toEqual(['a.ts']);
  expect(readers(away.id)).toBe(1);
  expect(result.current.course?.to).toBe(result.current.sites.find(site => site.region?.project.id === away.id)?.key);
});

it('does not report a partial survey without doors as measured empty', async () => {
  const { result, doors, enter } = mount(async () => survey([], true));
  await enter();
  expect(doors(away.id)).toEqual([]);
  expect(result.current.notice).toBe('No surveyed doors in this partial survey.');
});

it('withdraws renamed project gates during paging and reads each visited page once', async () => {
  const total = surveySize * 2 + 1;
  const doors = Array.from({ length: total }, (_, parcel) => ({
    path: 'folder-' + parcel, folder: true, parcel, extension: '.ts', files: 1, changed: 0,
  }));
  let directoryRevision = 'a'.repeat(64);
  const readRegion = vi.fn<NonNullable<ProjectTravel['readRegion']>>(async (_id, { directory, offset }) => ({
    checkoutId: 'checkout', branch: 'main', head: 'head', baseline: null, shallow: false,
    count: total, total: directory ? 1 : total, partial: false, observedAt: 1,
    tips: [], largest: [], changes: [], directoryRevision: directory ? 'b'.repeat(64) : directoryRevision,
    entries: directory ? [{ ...doors[0]!, path: directory + '/child', parcel: total }]
      : doors.slice(offset, offset + surveySize),
  }));
  const travel = { title: 'Projects', picker: null, places: [away], readRegion };
  const { result } = renderHook(() => useRegionWalk('scope', travel, 1));
  const enter = (offset = 0, directory = '') => act(() => result.current.enter(away, directory, offset));
  const destination = () => result.current.directories.get(result.current.course!.to)?.site.region?.entry.path;
  const reads = () => readRegion.mock.calls.map(([, { directory, offset }]) => [directory, offset]);

  await enter();
  const oldDoor = result.current.course!.to;
  expect(destination()).toBe('folder-0');
  await enter(0, 'folder-0');
  expect(destination()).toBe('folder-0/child');
  await enter(surveySize);
  expect(destination()).toBe('folder-' + surveySize);
  expect(reads()).toEqual([['', 0], ['folder-0', 0], ['', surveySize]]);

  doors[0] = { ...doors[0]!, path: 'folder-0-renamed' };
  directoryRevision = 'c'.repeat(64);
  await enter(surveySize * 2);
  expect(result.current.directories.has(oldDoor)).toBe(false);
  expect(result.current.sites).toHaveLength(0);
  expect(result.current.course).toBeUndefined();

  expect(reads()).toEqual([['', 0], ['folder-0', 0], ['', surveySize], ['', surveySize * 2]]);

  readRegion.mockClear();
  await enter();
  expect(destination()).toBe('folder-0-renamed');
  await enter(surveySize);
  await enter(surveySize * 2);
  expect(destination()).toBe('folder-' + surveySize * 2);
  expect(result.current.sites).toHaveLength(total);
  expect(reads()).toEqual([['', 0], ['', surveySize], ['', surveySize * 2]]);
});
