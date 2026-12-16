import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SourceVerificationError, type ProjectWork, type IndexedSurvey, type VerifiedSource } from '../model.ts';
import { bays, FileFront, FileAddress, RoomFloors, type PickDeclaration } from './FileFront.tsx';
import type { FileView } from './program.ts';
import type { Loading } from './interiors.ts';
import './Symbols.css';

export type SourceVisit = {
  scope: string;
  survey: IndexedSurvey;
  readSource: NonNullable<ProjectWork['readSource']>;
  pinSymbol: ProjectWork['pinSymbol'];
  path: string;
  invalidate: () => void;
};

const pageSize = 100;
type Reading = { file: VerifiedSource; lines: string[] } | { error: string; withdrawn?: boolean };

function directory(file: VerifiedSource, { path, survey }: SourceVisit): Reading {
  if (file.path !== path || !file.digest || !file.generation || file.generation !== survey.generation) {
    throw new SourceVerificationError('The file no longer matches this survey.');
  }
  const lines = file.source ? file.source.split(/\r?\n/) : [];
  const ids = new Set<string>();
  const occurrences = new Set<string>();
  for (const { id, occurrence, line, endLine } of file.symbols) {
    if (!id || ids.has(id) || !occurrence || occurrences.has(occurrence) ||
        !Number.isSafeInteger(line) || !Number.isSafeInteger(endLine) ||
        line < 1 || line > endLine || endLine > lines.length) {
      return { error: 'The symbol directory does not match this source. Refresh the directory.' };
    }
    ids.add(id);
    occurrences.add(occurrence);
  }
  return { file, lines };
}

export function SourceDirectory({ visit, close, show, pickDefinition }: {
  visit: SourceVisit;
  close: () => void;
  show: (view?: FileView, status?: (value: Loading) => void) => void;
  pickDefinition: PickDeclaration;
}) {
  const panel = useRef<HTMLElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const sourceGroup = useRef<HTMLDivElement>(null);
  const [reading, setReading] = useState<Reading>();
  const [attempt, retry] = useState(0);
  const [symbolId, select] = useState('');
  const [model, setModel] = useState<Loading>('loading');
  const [floor, setFloor] = useState(0);
  const [expanded, expand] = useState(false);
  const [offset, page] = useState(0);
  const { survey, path } = visit;
  const { checkoutId, head } = survey;
  const source = reading && 'file' in reading ? reading : undefined;
  const symbol = source?.file.symbols.find(item => item.id === symbolId);
  const start = floor * bays;
  const house = useMemo(() => source && ({
    file: source.file,
    definitions: source.file.symbols.slice(start, start + bays),
  }), [source, start]);
  useLayoutEffect(() => {
    if (!house) return;
    show(house, setModel);
    return () => show();
  }, [house, show]);
  const first = (symbol?.line ?? 1) + offset;
  const last = symbol?.endLine ?? source?.lines.length ?? 0;
  const end = Math.min(first - 1 + pageSize, last);

  useLayoutEffect(() => {
    const target = panel.current!;
    const walk = target.closest<HTMLElement>('.td-walk');
    target.focus({ preventScroll: true });
    return () => {
      const { activeElement, body } = target.ownerDocument;
      if (activeElement === body || target.contains(activeElement)) walk?.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function open() {
      try {
        const file = await visit.readSource({
          checkoutId, head, path, projectId: survey.projectId, generation: survey.generation,
        }, signal);
        if (!signal.aborted) setReading(directory(file, visit));
      } catch (error) {
        if (signal.aborted) return;
        const withdrawn = error instanceof SourceVerificationError;
        if (withdrawn) visit.invalidate();
        setReading({ withdrawn, error: error instanceof Error && error.message
          ? error.message : 'This checkout could not verify the file.' });
      }
    }
    void open();
    return () => controller.abort();
  }, [visit, attempt]);

  function choose(id: string) {
    select(id);
    if (source && id) {
      const i = source.file.symbols.findIndex(item => item.id === id);
      if (i >= 0) setFloor(Math.floor(i / bays));
    }
    page(0);
    picker.current?.focus();
  }
  function turnPage(delta: number) {
    sourceGroup.current?.focus({ preventScroll: true });
    page(offset + delta);
  }
  function refresh() {
    panel.current?.focus({ preventScroll: true });
    setReading(undefined);
    setFloor(0);
    setModel('loading');
    select('');
    page(0);
    retry(count => count + 1);
  }

  return <>
    {house && !expanded && model === 'ready' &&
      <FileFront house={house} pickDefinition={pickDefinition} choose={choose} />}
    <section ref={panel} className="td-symbols td-source-directory" aria-label="Symbol directory" tabIndex={-1}
      data-interior={house && 'file'} data-model={house && model} data-expanded={expanded}
      onPointerDown={e => e.stopPropagation()} onKeyUp={e => e.stopPropagation()}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          if (symbol) choose('');
          else close();
        }
      }}>
      <header>
        <strong>{source ? symbol?.name ?? 'Symbol directory' : path}</strong>
        {symbol && <button type="button" onClick={() => choose('')}>Back</button>}
        <button type="button" onClick={close}>Street</button>
        {source && <FileAddress path={source.file.path} revision={head} />}
      </header>
      {!reading && <p role="status">Verifying source…</p>}
      {reading && 'error' in reading && <>
        <p role="alert">Source unavailable. {reading.error}</p>
        {!reading.withdrawn && <button type="button" onClick={refresh}>Retry {path}</button>}
      </>}
      {source && <>
        {model === 'loading' && <small role="status">Opening the building…</small>}
        {model === 'unavailable' && <small role="alert">Building model unavailable. You can still use the directory.</small>}
        <small>Verified source only · Operation flow unavailable</small>
        <button type="button" aria-pressed={expanded} onClick={() => expand(!expanded)}>
          {expanded ? 'Show building' : 'Expand source'}
        </button>
        <details>
          <summary>Verified on read · Source details</summary>
          <small>Checkout {checkoutId}</small>
          <small>{head ? 'Revision ' + head : 'Revision unavailable'}</small>
          <small>Generation {source.file.generation}</small>
          <small>Digest {source.file.digest}</small>
          {symbol && <small>Symbol ID {symbol.id}</small>}
        </details>
        {source.file.limitations.map((reason, i) => <small key={i}>{reason}</small>)}
        {!expanded && model === 'ready' && !!source.file.symbols.length &&
          <RoomFloors count={source.file.symbols.length} start={start} setFloor={next => {
            choose('');
            setFloor(next);
          }} />}
        {source.file.symbols.length ? <label>Go to symbol
          <select ref={picker} value={symbolId} onChange={e => choose(e.currentTarget.value)}>
            <option value="">Entire file</option>
            {source.file.symbols.map(({ id, name, kind, line, endLine }) =>
              <option key={id} value={id}>{name} · {kind} · L{line}–{endLine}</option>)}
          </select>
        </label> : <p>No verified declarations in this file.</p>}
        <div className="td-symbol-steps">
          {symbol && visit.pinSymbol && (
            <button type="button" onClick={() => visit.pinSymbol?.(symbol.occurrence)}>Pin to Code</button>
          )}
          <button type="button" onClick={refresh}>Refresh file</button>
          {offset > 0 && <button type="button" onClick={() => turnPage(-pageSize)}>Previous lines</button>}
          {end < last && <button type="button" onClick={() => turnPage(pageSize)}>Next lines</button>}
          {last > 0 && <small aria-live="polite">Lines {first}–{end}</small>}
        </div>
        {last ? <div ref={sourceGroup} role="group" aria-label="Source" tabIndex={0}>
          <code>
            {source.lines.slice(first - 1, end).map((line, i) =>
              <span key={first + i} data-line={first + i}>{line}{first + i < source.lines.length && '\n'}</span>)}
          </code>
        </div> : <p>Empty file.</p>}
      </>}
    </section>
  </>;
}
