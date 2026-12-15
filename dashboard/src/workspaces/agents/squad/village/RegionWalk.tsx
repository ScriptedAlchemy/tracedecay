import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ProjectTravel, RepositorySurvey, TravelPlace } from '../model.ts';
import { regionStreet, surveySize, type DistrictSite } from './coastalDistrict.ts';
import type { Course } from './threadTravel.ts';

type Street = {
  project: TravelPlace;
  directory: string;
  offset: number;
  survey: RepositorySurvey;
  sites: DistrictSite[];
};

function sameCheckout(a: RepositorySurvey, b: RepositorySurvey) {
  return a.checkoutId === b.checkoutId && a.head === b.head && a.branch === b.branch &&
    a.source === b.source && (a.source !== 'indexed' || b.source === 'indexed' && a.generation === b.generation);
}

export function useRegionWalk(scope: string, travel: ProjectTravel | undefined, firstRow: number) {
  const projects = (travel?.places ?? []).filter(place => place.id !== travel?.currentId)
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const registry = JSON.stringify([scope, travel?.currentId, !!travel?.readRegion, firstRow, projects]);
  const active = useRef<AbortController | undefined>(undefined);
  const [world, setWorld] = useState<{ registry: string; streets: Street[] }>({ registry, streets: [] });
  const [course, walk] = useState<Course>();
  const [notice, tell] = useState('');
  const streets = world.streets;
  const sites = useMemo(() => streets.flatMap(street => street.sites), [streets]);
  if (registry !== world.registry) {
    setWorld({ registry, streets: [] });
    walk(undefined);
    tell('');
  }
  useLayoutEffect(() => () => active.current?.abort(), [registry]);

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
  async function enter(project: TravelPlace, directory = '', offset = 0) {
    if (!travel?.readRegion || !projects.some(place => place.id === project.id)) return;
    cancel();
    function invalidate(message: string) {
      setWorld(previous => ({ ...previous, streets: previous.streets.filter(street => street.project.id !== project.id) }));
      tell(message);
    }
    const controller = new AbortController();
    active.current = controller;
    tell('Reading ' + project.label + '…');
    try {
      const survey = await travel.readRegion(project.id, { directory, offset, branches: false }, controller.signal);
      if (controller.signal.aborted) return;
      if (survey.source === 'indexed' && survey.projectId !== project.id) throw new Error('Wrong project');
      const prior = streets.filter(street => street.project.id === project.id);
      if (prior.some(street => !sameCheckout(street.survey, survey))) {
        invalidate('Checkout changed. Re-enter the project to refresh its streets.');
        return;
      }
      const known = prior.find(street => street.directory === directory && street.offset === offset);
      // A changed directory size can shift a retried offset even at the same HEAD.
      if (prior.some(street => street.directory === directory && street.survey.total !== survey.total) ||
          (known && JSON.stringify(known.survey.entries) !== JSON.stringify(survey.entries))) {
        invalidate('Directory changed. Re-enter the project to refresh its streets.');
        return;
      }
      // Local files already occupy the even lanes. Only visiting projects need reserved rows.
      if (survey.entries.length > surveySize) throw new Error('Street exceeds the survey limit');
      const row = firstRow + projects.findIndex(place => place.id === project.id);
      const occupied = prior.reduce((count, street) => count + street.sites.length, 0);
      const next = known?.sites ?? regionStreet(project, survey.checkoutId, survey.entries, row, projects.length, occupied);
      if (!next.length) return tell('No surveyed doors here.');
      if (!known && next.some(site => sites.some(other => other.key === site.key))) {
        invalidate('Directory changed. Re-enter the project to refresh its streets.');
        return;
      }
      if (!known) setWorld({ registry, streets: [...streets, { project, directory, offset, survey, sites: next }] });
      go(next[0]!.key);
    } catch {
      if (!controller.signal.aborted) invalidate('Project streets unavailable. Try again.');
    }
  }
  function gate(site: DistrictSite) {
    if (!site.region) return;
    const { project, entry } = site.region;
    const street = streets.find(row => row.sites.includes(site))!;
    const next = street.offset + street.sites.length;
    return <section className="td-coast-card" aria-label="Project street">
      <strong>{project.label} · {entry.path}</strong>
      <small>{project.id} · {street.survey.branch ?? street.survey.checkoutId}
        {street.survey.partial && ' · Partial survey'}</small>
      <div>
        {entry.folder && <button type="button" onClick={() => void enter(project, entry.path)}>Walk into folder</button>}
        {next < street.survey.total && <button type="button"
          onClick={() => void enter(project, street.directory, next)}>Walk to next street</button>}
        <button type="button" onClick={() => go(JSON.stringify(['project', project.id]))}>Walk back to gate</button>
      </div>
      {notice && <small role="status">{notice}</small>}
    </section>;
  }
  const regionPlaces = travel?.regionPlaces;
  const directories = useMemo(() => new Map(streets.flatMap(street => {
    const read = street.survey.source === 'workspace' ? undefined : regionPlaces?.(street.project.id);
    return street.sites.map(site => [site.key, { site, survey: street.survey, read }] as const);
  })), [streets, regionPlaces]);
  return { sites, gate, enter, notice, course, cancel, go, directories,
    finish(success: boolean) {
      walk(undefined);
      if (!success) tell('Route unavailable');
    },
  };
}
