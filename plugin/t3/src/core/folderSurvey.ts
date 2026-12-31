// A checkout-map page for a project folder that is no Git checkout, built from T3's listing of that folder. T3 never
// lets a worker read such a folder, so this page names only what the listing names. Pure, so the TLA model in
// plugin/t3/tla/folderSurvey.tla.ts checks this exact code.

export const folderPageSize = 12;

/** What T3 lists for a plain project folder. Paths are relative and use `/`. */
export interface FolderListing {
  readonly files: readonly { readonly path: string; readonly size: number }[];
  readonly repositories: readonly { readonly path: string; readonly repositoryId: string }[];
  readonly truncated: boolean;
  readonly partial: boolean;
}

export interface FolderRequest {
  readonly directory: string;
  readonly offset: number;
  readonly branches: boolean;
  readonly search?: string;
  readonly filesOnly?: boolean;
  readonly locate?: string;
}

export interface FolderEntry {
  readonly path: string; readonly folder: boolean; readonly files: number; readonly changed: 0; readonly extension: string;
  readonly bytes?: number; readonly repository?: true;
}

export type FolderPage =
  | {
    readonly state: 'page'; readonly entries: readonly FolderEntry[];
    /** Files the listing names beneath the directory. A repository's own files are not among them. */
    readonly count: number; readonly total: number; readonly fileLimit?: number;
  }
  /** A plain folder has no Git history or search index, and a directory the listing does not name is missing. */
  | { readonly state: 'refused'; readonly cause: 'invalid-input' | 'missing' };

const extensionOf = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).slice(0, 16) : '';
};
const within = (directory: string, path: string) => directory === '' || path.startsWith(directory + '/');
const byPath = (a: { readonly path: string }, b: { readonly path: string }) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

export function folderSurvey(listing: FolderListing, request: FolderRequest): FolderPage {
  if (request.branches || request.search || request.locate !== undefined) return { state: 'refused', cause: 'invalid-input' };
  const { directory } = request;
  const files = listing.files.filter(file => within(directory, file.path));
  const repositories = listing.repositories.filter(row => within(directory, row.path));
  // Only a directory holding listed files or repositories exists here. A repository's entrance is no directory of this
  // folder: its own map is reached by its ID.
  if (directory !== '' && (!files.length && !repositories.length || listing.repositories.some(row => row.path === directory)))
    return { state: 'refused', cause: 'missing' };
  const fileLimit = listing.truncated ? { fileLimit: listing.files.length } : {};
  if (request.filesOnly) {
    const all = files.map(({ path, size }): FolderEntry =>
      ({ path, folder: false, files: 1, changed: 0, extension: extensionOf(path), bytes: size })).sort(byPath);
    return { state: 'page', entries: all.slice(request.offset, request.offset + folderPageSize), count: files.length, total: all.length, ...fileLimit };
  }
  const prefix = directory === '' ? '' : directory + '/';
  const children = new Map<string, FolderEntry>();
  for (const row of repositories) {
    const rest = row.path.slice(prefix.length);
    const name = prefix + rest.split('/')[0];
    if (name === row.path) children.set(name, { path: name, folder: true, files: 0, changed: 0, extension: '', repository: true });
    else if (!children.has(name)) children.set(name, { path: name, folder: true, files: 0, changed: 0, extension: '' });
  }
  for (const file of files) {
    const rest = file.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) {
      children.set(file.path, { path: file.path, folder: false, files: 1, changed: 0, extension: extensionOf(file.path), bytes: file.size });
      continue;
    }
    const name = prefix + rest.slice(0, slash);
    const held = children.get(name);
    // A repository's files are counted in its own map, never in the folder around it.
    if (held?.repository) continue;
    children.set(name, { path: name, folder: true, files: (held?.files ?? 0) + 1, changed: 0, extension: held?.extension ?? '' });
  }
  const ordered = [...children.values()].sort((a, b) => Number(b.folder) - Number(a.folder) || byPath(a, b));
  return {
    state: 'page', entries: ordered.slice(request.offset, request.offset + folderPageSize),
    count: files.length, total: ordered.length, ...fileLimit,
  };
}
