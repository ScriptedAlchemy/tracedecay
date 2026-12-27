import type { ProjectTravel, ProjectWork } from '../model.ts';
import { districtPlaces, fileAddress, surveySize } from './coastalDistrict.ts';
import { landNeeded } from './neighborhood.ts';
import { useRegionLand } from './regionLand.ts';
import type { useSurvey } from './useSurvey.ts';

export function MapDoors({ survey, travel, inspect }: {
  survey: ReturnType<typeof useSurvey>;
  travel: ProjectTravel | undefined;
  inspect: ProjectWork['inspectPath'];
}) {
  const { value, query, go, error } = survey;
  const { directory, offset } = query;
  const active = travel?.currentId ?? '';
  // Shared land comes from the host. A text list only needs this project's claim.
  const places = travel?.readLand ? travel.places?.filter(place => place.id === active) : travel?.places;
  const land = useRegionLand(places, active, travel?.readLand, value ? landNeeded(query, value, offset) : 0);
  const visit = (directory: string, offset = 0) => go({ directory, offset, branches: false });
  if (error) return <p role="status">Street unavailable. <button type="button" onClick={survey.refresh}>Retry street</button></p>;
  if (!value) return <p role="status">Reading street…</p>;
  const sites = new Map(districtPlaces([], value, offset, [], land.table, active).map(site => [site.key, site]));
  return <section className="td-map-doors" aria-label="File doors">
    <strong>{directory || 'Project root'}</strong> · {value.branch ?? value.head?.slice(0, 12) ?? 'No revision'}
    {value.partial && <small> · Partial survey</small>}
    {directory && <button type="button" onClick={() => visit(directory.slice(0, Math.max(0, directory.lastIndexOf('/'))))}>Up one folder</button>}
    {value.entries.map(entry => {
      const key = fileAddress(value.checkoutId, entry.path);
      const site = sites.get(key);
      if (entry.repository) return <p key={key}>{entry.path} · Separate checkout</p>;
      if (entry.folder) return <button type="button" key={key} onClick={() => visit(entry.path)}>Folder · {entry.path}</button>;
      return <details key={key} onToggle={({ currentTarget }) => {
        if (currentTarget.open) currentTarget.scrollIntoView?.({ block: 'nearest' });
      }}>
        <summary>{entry.path}</summary>
        {site ? <small>{site.rise ? 'Hillside' : 'Street'} · Elevation {site.y.toFixed(2)}</small>
          : <small>Elevation unavailable</small>}
        {inspect && <button type="button" onClick={() => inspect(entry.path)}>Inspect file</button>}
      </details>;
    })}
    {!value.entries.length && <p>No surveyed doors here.</p>}
    {offset > 0 && <button type="button" onClick={() => visit(directory, Math.max(0, offset - surveySize))}>Previous street</button>}
    {offset + surveySize < value.total && <button type="button" onClick={() => visit(directory, offset + surveySize)}>Next street</button>}
  </section>;
}
