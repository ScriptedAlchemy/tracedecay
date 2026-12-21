import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ProjectTravel, ProjectWork, RepositorySurvey, TravelPlace } from '../model.ts';
import { placeTable, regionStreet, surveySize, type DistrictSite } from './coastalDistrict.ts';
import { rememberRegions, savedRegions } from './regionReservations.ts';
import { FolderScale } from './FolderScale.tsx';
import { buildingDescription } from './buildingProfile.ts';
import { worldMap } from './worldmap.ts';
import type { Course } from './threadTravel.ts';

type Street = {
  project: TravelPlace;
  directory: string;
  offset: number;
  survey: RepositorySurvey;
  occupied: number;
  read: ProjectWork['readPlaces'];
  sites: DistrictSite[];
};

function sameCheckout(a: RepositorySurvey, b: RepositorySurvey) {
  return a.checkoutId === b.checkoutId && a.head === b.head && a.branch === b.branch &&
    a.source === b.source && (a.source !== 'indexed' || b.source === 'indexed' && a.generation === b.generation);
}

export function useRegionWalk(scope: string, travel: ProjectTravel | undefined) {
  const { places, currentId, readRegion, readRegionGraph: readGraph, regionPlaces } = travel ?? {};
  const canRead = !!readRegion;
  const reservationScope = JSON.stringify([scope, currentId]);
  const priorTable = useRef<{ scope: string; table: ReturnType<typeof placeTable> } | undefined>(undefined);
  const { projects, registry, scopeKey, table } = useMemo(() => {
    const current = places?.find(place => place.id === currentId);
    const ordered = (places ?? []).filter(place => place.id !== currentId)
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const previous = priorTable.current?.scope === reservationScope
      ? priorTable.current.table : places?.length ? savedRegions(reservationScope) : undefined;
    const table = placeTable(places ?? [], currentId, previous);
    return {
      projects: new Map(ordered.map(project => [project.id, project])),
      registry: JSON.stringify([[...table.slots].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), ordered]),
      scopeKey: JSON.stringify([scope, currentId, current?.generation, canRead]),
      table,
    };
  }, [places, currentId, scope, canRead, reservationScope]);
  useLayoutEffect(() => {
    if (!table.slots.size) return;
    priorTable.current = { scope: reservationScope, table };
    rememberRegions(reservationScope, table);
  }, [reservationScope, table]);
  const active = useRef<AbortController | undefined>(undefined);
  const pending = useRef(new Map<Street, AbortController>());
  const [world, setWorld] = useState<{
    scopeKey: string; registry: string; readGraph: typeof readGraph; regionPlaces: typeof regionPlaces; streets: Street[];
  }>({ scopeKey, registry, readGraph, regionPlaces, streets: [] });
  const [course, walk] = useState<Course>();
  const [notice, tell] = useState('');
  const streets = world.streets;
  const sites = useMemo(() => streets.flatMap(street => street.sites), [streets]);
  // T3 recreates readRegion on render. Its graph and room readers follow the host read capability.
  const sameAuthority = scopeKey === world.scopeKey && readGraph === world.readGraph && regionPlaces === world.regionPlaces;
  if (!sameAuthority || registry !== world.registry) {
    const retained = sameAuthority ? streets.flatMap(street => {
      const project = projects.get(street.project.id);
      if (!project?.generation || project.generation !== street.project.generation) return [];
      const sites = regionStreet(project, street.survey.checkoutId, street.survey.entries,
        table, street.occupied).map((site, i) => {
        const profile = street.sites[i]?.profile;
        return profile ? { ...site, profile } : site;
      });
      return [{ ...street, project, sites }];
    }) : [];
    setWorld({ scopeKey, registry, readGraph, regionPlaces, streets: retained });
    // The walk samples geometry per course. Replan if its door still exists.
    walk(course && retained.some(street => street.sites.some(site => site.key === course.to)) ? { ...course } : undefined);
    tell('');
  }
  useLayoutEffect(() => () => {
    active.current?.abort();
    for (const request of pending.current.values()) request.abort();
    pending.current.clear();
  }, [scopeKey, registry, readGraph, regionPlaces]);

  function cancel() {
    active.current?.abort();
    active.current = undefined;
    walk(undefined);
    tell('');
  }
  function go(to: string, arrival?: Course['arrival']) {
    cancel();
    walk({ to, ...(arrival && { arrival }) });
  }
  function retireGraph(street: Street) {
    pending.current.get(street)?.abort();
    pending.current.delete(street);
  }
  async function enter(destination: TravelPlace, directory = '', offset = 0) {
    const project = projects.get(destination.id);
    if (!readRegion || !project) return;
    cancel();
    const prior = streets.filter(street => street.project.id === project.id);
    function invalidate(message: string) {
      for (const street of prior) retireGraph(street);
      setWorld(previous => ({ ...previous, streets: previous.streets.filter(street => street.project.id !== destination.id) }));
      tell(message);
    }
    const controller = new AbortController();
    active.current = controller;
    tell('Reading ' + project.label + '…');
    try {
      const survey = await readRegion(project.id, { directory, offset, branches: false }, controller.signal);
      if (controller.signal.aborted) return;
      if (survey.source === 'indexed' && survey.projectId !== project.id) throw new Error('Wrong project');
      if (prior.some(street => !sameCheckout(street.survey, survey))) {
        invalidate('Checkout changed. Re-enter the project to refresh its streets.');
        return;
      }
      const known = prior.find(street => street.directory === directory && street.offset === offset);
      const addresses = (page: RepositorySurvey) =>
        JSON.stringify(page.entries.map(({ path, folder, parcel }) => [path, folder, parcel]));
      // The same HEAD and total can still have different doors on an earlier page.
      if (prior.some(street => street.directory === directory && (
        street.survey.total !== survey.total ||
        (street.survey.source !== 'indexed' && survey.source !== 'indexed' &&
          street.survey.directoryRevision !== survey.directoryRevision)
      )) || (known && addresses(known.survey) !== addresses(survey))) {
        invalidate('Directory changed. Re-enter the project to refresh its streets.');
        return;
      }
      if (survey.entries.length > surveySize) throw new Error('Street exceeds the survey limit');
      const last = prior.at(-1);
      const nextLot = last ? last.occupied + last.sites.length : 0;
      const occupied = known?.occupied ?? (last?.directory === directory ? nextLot : Math.ceil(nextLot / surveySize) * surveySize);
      const next = regionStreet(project, survey.checkoutId, survey.entries, table, occupied);
      if (!next.length) return tell(survey.partial ? 'No surveyed doors in this partial survey.' : 'No surveyed doors here.');
      const occupiedLots = (known ? [] : sites).concat(next);
      if (new Set(occupiedLots.map(s => s.key)).size !== occupiedLots.length ||
          new Set(occupiedLots.map(s => [s.lane, s.x, s.side].join(','))).size !== occupiedLots.length) {
        invalidate('Directory changed. Re-enter the project to refresh its streets.');
        return;
      }
      // A visit admits doors immediately. A slow or refused graph read must
      // neither stall the walk nor reuse the previous visit's evidence.
      const fresh: Street = { project, directory, offset, survey, occupied, sites: next,
        read: survey.source === 'workspace' ? undefined : regionPlaces?.(project.id) };
      if (known) retireGraph(known);
      setWorld(previous => ({ ...previous, streets: known
        ? previous.streets.map(row => row.sites[0]?.key === next[0]!.key ? fresh : row)
        : [...previous.streets, fresh] }));
      go(next[0]!.key);
      if (!readGraph || survey.source === 'workspace') return;
      const request = new AbortController();
      pending.current.set(fresh, request);
      try {
        const graph = await readGraph(project.id, {
          checkoutId: survey.checkoutId, head: survey.head, paths: survey.entries.map(entry => entry.path),
          ...(survey.source === 'indexed' && { projectId: survey.projectId, generation: survey.generation }),
        }, request.signal);
        if (request.signal.aborted) return;
        const { profiles } = worldMap(survey.entries, survey, graph);
        if (!profiles.size) return;
        const sites = fresh.sites.map(site => {
          const profile = profiles.get(site.region!.entry.path);
          return profile ? { ...site, profile } : site;
        });
        setWorld(previous => ({ ...previous, streets: previous.streets.map(row =>
          row === fresh ? { ...row, sites } : row) }));
      } catch {
        if (!request.signal.aborted) tell('Project structure unavailable. You can still explore.');
      } finally {
        pending.current.delete(fresh);
      }
    } catch {
      if (!controller.signal.aborted) invalidate('Project streets unavailable. Try again.');
    }
  }
  function gate(site: DistrictSite) {
    if (!site.region) return;
    const { project, entry } = site.region;
    const { street } = directories.get(site.key)!;
    const next = street.offset + street.sites.length;
    return <section className="td-coast-card" aria-label="Project street">
      <strong>{project.label} · {entry.path}</strong>
      <small>{project.id} · {street.survey.branch ?? street.survey.checkoutId}
        {!entry.folder && street.survey.partial && ' · Partial survey'}</small>
      {entry.folder && <FolderScale entry={entry} partial={street.survey.partial} />}
      {site.profile && <small>{buildingDescription(site.profile)}</small>}
      <div>
        {entry.folder && <button type="button" onClick={() => void enter(project, entry.path)}>Walk into folder</button>}
        {next < street.survey.total && <button type="button"
          onClick={() => void enter(project, street.directory, next)}>Walk to next street</button>}
        <button type="button" onClick={() => go(JSON.stringify(['project', project.id]))}>Walk back to gate</button>
      </div>
      {notice && <small role="status">{notice}</small>}
    </section>;
  }
  const directories = useMemo(() => new Map(streets.flatMap(street =>
    street.sites.map(site => [site.key, { site, street, survey: street.survey, read: street.read }] as const))), [streets]);
  return { sites, gate, enter, notice, course, cancel, go, directories, table,
    finish(success: boolean) {
      walk(undefined);
      if (!success) tell('Route unavailable');
    },
  };
}
