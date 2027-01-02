import { useEffect, useState, type ReactNode } from 'react';
import type { ProjectWork } from '../model.ts';

type Read = NonNullable<ProjectWork['readMap']>;
/** `near` marks files that only resemble what was asked for, because none matches it. */
type Matches = { readonly text: string; readonly paths: readonly string[]; readonly near: boolean };

const shown = 6, typing = 150;
const fileName = (path: string) => path.split('/').at(-1)!;

/** The parts of a mistyped name that may still be right, the longest first. */
function parts(text: string) {
  const stem = fileName(text).replace(/\.[^.]*$/, '');
  const words = stem.match(/[A-Z]?[a-z0-9]+|[A-Z0-9]+/g) ?? [];
  return [...new Set([fileName(text), stem, ...words.sort((a, b) => b.length - a.length)])]
    .filter(part => part.length > 2 && part !== text).slice(0, 4);
}

/** Files of the surveyed checkout for a whole or partial path. A name that starts with the text comes first. */
export async function findFiles(read: Read, asked: string, signal: AbortSignal): Promise<Matches> {
  async function search(part: string) {
    const wanted = part.toLowerCase();
    const page = await read({ directory: '', offset: 0, branches: false, search: part }, signal);
    signal.throwIfAborted();
    const rank = (path: string) => path.toLowerCase() === wanted ? 0 : fileName(path).toLowerCase().startsWith(fileName(wanted)) ? 1 : 2;
    return page.entries.filter(entry => !entry.folder && entry.path.toLowerCase().includes(wanted)).map(({ path }) => path)
      .sort((a, b) => rank(a) - rank(b) || a.length - b.length || (a < b ? -1 : 1)).slice(0, shown);
  }
  const text = asked.trim();
  const paths = await search(text);
  if (paths.length) return { text, paths, near: false };
  for (const part of parts(text)) {
    const near = await search(part);
    if (near.length) return { text, paths: near, near: true };
  }
  return { text, paths: [], near: true };
}

function useFileMatches(read: Read, asked: string, delay: number) {
  const [matches, save] = useState<Matches>();
  const text = asked.trim();
  useEffect(() => {
    if (text.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      // A failed search offers nothing. The lookup of the path itself says what is wrong.
      findFiles(read, text, controller.signal).then(save, () => {});
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [read, text, delay]);
  return matches?.text === text ? matches : undefined;
}

function Choices({ matches, go, missing }: { matches: Matches | undefined; go: (path: string) => void; missing?: ReactNode }) {
  if (!matches) return;
  return <>
    {matches.near && missing}
    {matches.near && matches.paths.length > 0 && <small>Nearest files</small>}
    {matches.paths.map(path => <button type="button" className="td-file-choice" key={path} onClick={() => go(path)}>{path}</button>)}
  </>;
}

/** Files like one that is not in this checkout. */
export function NearestFiles({ read, path, go }: { read: Read; path: string; go: (path: string) => void }) {
  return <Choices matches={useFileMatches(read, path, 0)} go={go} />;
}

/** Takes the walker to a file. It offers files while the user types, so a partial path is enough. */
export function FindFile({ read, go }: { read: Read; go: (path: string) => void }) {
  const [text, setText] = useState('');
  const matches = useFileMatches(read, text, typing);
  function choose(path: string) {
    setText('');
    go(path);
  }
  return <form onKeyDown={event => event.stopPropagation()} onKeyUp={event => event.stopPropagation()}
    onSubmit={event => {
      event.preventDefault();
      const path = text.trim();
      const only = matches && !matches.near && matches.paths.length === 1 ? matches.paths[0] : undefined;
      if (path) choose(only ?? path);
    }}>
    <input required name="path" aria-label="Project file path" placeholder="File name or path" maxLength={360}
      autoComplete="off" value={text} onChange={event => setText(event.currentTarget.value)} />
    <button type="submit">Walk to file</button>
    {/* The sign around this form already announces what changes in it. */}
    <div>
      <Choices matches={matches} go={choose} missing={<small>“{matches?.text}” is not in this checkout.</small>} />
    </div>
  </form>;
}
