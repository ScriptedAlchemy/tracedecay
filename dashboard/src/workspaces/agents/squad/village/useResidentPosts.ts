import { useLayoutEffect, useMemo, useRef } from 'react';
import type { RepositorySurvey } from '../model.ts';
import type { DistrictSite } from './coastalDistrict.ts';
import { placedAt, residentPosts } from './residentTravel.ts';
import type { Resident } from './residents.ts';

/**
 * Places each thread at its latest evidence. Only evidence that arrives while
 * the village watches starts a walk from home. Loading a street does not.
 */
export function useResidentPosts(people: readonly Resident[], sites: readonly DistrictSite[],
  survey: RepositorySurvey | undefined, scope: string, homes: ReadonlyMap<string, string>) {
  const seen = useRef<{ scope: string; at: ReadonlyMap<string, number | undefined> }>({ scope, at: new Map() });
  const posts = useMemo(() => residentPosts(people, sites, survey, scope, homes).map(post => {
    const { id } = post.row.actor;
    const known = seen.current.scope === scope ? seen.current.at : undefined;
    const home = known?.has(id) && known.get(id) !== post.visit.at ? homes.get(id) : undefined;
    return home === undefined ? post : { ...post, visit: { ...post.visit, home } };
  }), [people, sites, survey, scope, homes]);
  useLayoutEffect(() => {
    if (survey) seen.current = { scope, at: new Map(people.map(row => [row.actor.id, placedAt(row, survey.head)])) };
  }, [people, survey, scope]);
  return posts;
}
