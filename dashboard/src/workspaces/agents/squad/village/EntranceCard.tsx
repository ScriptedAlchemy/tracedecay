import type { DistrictSite } from './coastalDistrict.ts';
import { folderFacts, folderRole, roleNames } from './quarter.ts';

/**
 * What a folder's gate tells a visitor. A folder is a neighbourhood, so nothing
 * here opens it: the street goes on under the arch. Counts are the survey's own.
 */
export function EntranceCard({ site, partial, listed, reachable, go }: {
  site: DistrictSite;
  partial: boolean;
  /** The reader lists names only, without Git or a census. */
  listed: boolean;
  reachable: (key: string) => boolean;
  go: (key: string) => void;
}) {
  const { gateway } = site, entry = site.entry ?? site.region?.entry;
  if (!gateway || !entry) return;
  const { kind, begins, ways, further, glimpse } = gateway;
  const facts = folderFacts(entry), outer = begins.slice(0, -1);
  if (kind === 'wayside') return <>
    <small>{entry.repository ? 'Entrance to a separate Git repository' : 'Entrance to a folder'}{facts.length > 0 && ' · ' + facts.join(' · ')}</small>
    <small>{!entry.repository ? 'Its files aren’t counted here.'
      : listed ? 'Only names can be read here. File counts, changes, branches and code links can’t.'
      : 'Its files belong to another repository, so this survey can’t read them.'}
      {entry.repository && ' To walk its streets, open it as its own project.'}</small>
  </>;
  const near = ways.filter(way => reachable(way.key));
  return <>
    <small>{kind === 'signpost' ? begins.length ? 'The folder’s own street' : 'The project’s own street' : 'Entrance to a neighbourhood · ' + roleNames[folderRole(entry)]}</small>
    {glimpse ? <small>Its street hasn’t been read yet.</small>
      : <small>{[...facts, !entry.changed && 'No changes', partial && 'Partial survey'].filter(Boolean).join(' · ')}</small>}
    {outer.length > 0 && <small>Also begins here: {outer.join(' · ')}</small>}
    {near.length > 0 && <details>
      <summary>{ways.length + further} {ways.length + further === 1 ? 'subfolder' : 'subfolders'} from here</summary>
      <div>{near.map(({ path, key }) => <button key={path} type="button" onClick={() => go(key)}>Walk to {path}</button>)}</div>
      {further > 0 && <small>{further} more further along.</small>}
    </details>}
  </>;
}
