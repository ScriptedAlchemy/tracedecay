import { useMemo, useState } from 'react';
import { StructureReadV12Schema, type GraphNodeV1, type GraphTotalsV1, type StrataMeasurementV1 } from '../../contracts/generated';
import { useStructure } from '../../data/query/structure';
import { FileSymbols } from '../../workspaces/code/FileSymbols';
import { Stage } from './Stage';
import { fileTree, type District } from './fileMap';
import { indexFindings, type Findings } from './reachability';
import { useReachability } from './useReachability';
import { silicon } from './silicon';
import './projectMap.css';

export function useProjectMapRead(enabled: boolean) {
  const read = useStructure<StrataMeasurementV1>(
    ['graph', 'strata'], '/api/plugins/graph/strata', StructureReadV12Schema, { enabled },
  );
  const map = !read.isError && read.data?.outcome === 'measured' && read.data.measurement.files.length
    ? read.data.measurement : undefined;
  return { map, observedAt: read.dataUpdatedAt };
}

export function useProjectMap(enabled: boolean) {
  return useProjectMapRead(enabled).map;
}

type Props = {
  measurement: StrataMeasurementV1;
  totals?: GraphTotalsV1 | null;
  onPin: (node: GraphNodeV1) => void;
};

export function ProjectMap({ measurement, totals, onPin }: Props) {
  const [file, setFile] = useState('');
  const [review, setReview] = useState(false);
  const scan = useReachability(measurement.graph_generation, review);
  const report = review && !scan.isFetching && !scan.isError ? scan.data : undefined;
  const evidence = useMemo(() => {
    if (!file || !report) return undefined;
    return {
      candidates: report.candidates.filter(row => row.path === file),
      unmounted: report.unmounted.filter(row => row.path === file),
    };
  }, [file, report]);
  return <>
    <FileDie measurement={measurement} totals={totals} onFile={setFile}
      report={report} controls={<>
        <button type="button" className="file-scan" aria-pressed={review}
          onClick={() => setReview(!review)}>Reachability</button>
        {review && (scan.isFetching ? <span role="status">Scanning…</span> : <>
          {scan.isError && <span role="status">{scan.error.message}</span>}
          <button type="button" onClick={() => void scan.refetch()}>Rescan</button>
        </>)}
      </>} />
    {file && <FileSymbols path={file} evidence={evidence} onClose={() => setFile('')}
      onPin={node => { setFile(''); onPin(node); }} />}
  </>;
}

export function FileDie({ measurement, totals, onFile, report, controls }: Omit<Props, 'onPin'> & {
  onFile: (path: string) => void;
  report?: (Findings & { limitations: string[] }) | undefined;
  controls?: React.ReactNode;
}) {
  const root = useMemo(() => fileTree(measurement.files), [measurement]);
  const [trail, setTrail] = useState<District[]>([]);
  const [filter, setFilter] = useState('');
  const stack = trail[0] === root ? trail : [root];
  const item = stack.at(-1)!;
  const findings = useMemo(() => report && indexFindings(root, report), [root, report]);
  const draw = useMemo(() => silicon(item, findings?.counts), [item, findings]);
  const [cursor, setCursor] = useState(0);
  const paths = useMemo(() => findings ? [...findings.byPath.keys()].sort() : [], [findings]);
  const index = cursor % (paths.length || 1);
  const needle = filter.trim().toLowerCase();
  const matches = useMemo(() => needle ? measurement.files.filter(f =>
    f.path.toLowerCase().includes(needle)) : [], [measurement, needle]);
  const up = () => setTrail(stack.slice(0,-1));
  const enter = (id: string) => {
    const row = item.children[Number(id)];
    if (!row) return;
    if (row.file) onFile(row.path);
    else setTrail([...stack, row]);
  };

  return <section className="file-die" aria-label="Indexed files">
    <div className="file-die-bar">
      {item !== root && <button type="button" onClick={up}>← Up</button>}
      <strong title={item.path}>{item === root ? 'Project' : item.path || item.name}</strong>
      <span>{item.count.toLocaleString()}{item !== root || totals && totals.files !== root.count
        ? ' / ' + (totals?.files ?? root.count).toLocaleString() : ''} files</span>
      {totals && item === root && <span>{totals.nodes.toLocaleString()} nodes · {totals.edges.toLocaleString()} links</span>}
      {controls}
      <input type="search" value={filter} aria-label="Find indexed file" placeholder="Find file…"
        onChange={event => setFilter(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') { setFilter(''); event.stopPropagation(); }
          if (event.key === 'Enter' && matches[0] && !event.nativeEvent.isComposing) {
            // Native Enter activation would click the newly focused close button.
            event.preventDefault();
            onFile(matches[0].path);
          }
        }} />
    </div>
    {needle && <div className="file-die-results">
      {matches.length > 12 ? 'First 12 of ' + matches.length.toLocaleString() : matches.length ? '' : 'No matching files'}
      {matches.slice(0,12).map(f => <button key={f.path} type="button" onClick={() => onFile(f.path)}>{f.path}</button>)}
    </div>}
    {report && findings && <div className="file-review">
      <details>
        <summary>{report.unmounted.length > 0 && <><b>▲ {report.unmounted.length} unmounted</b> · </>}
          <em>● {report.candidates.length} possibly unused</em> · {report.unmounted.length ? 'Partial' : 'Mount coverage partial'}</summary>
        <div>
          <p>Triangles mark files outside declared entry paths. Circles mark symbols without indexed incoming references. Check dynamic and external uses before removal.</p>
          {findings.outside.size > 0 && <p>{findings.outside.size} affected paths lie outside this map. Use the arrows to inspect them.</p>}
          {report.limitations.map((line,i) => <p key={i}>{line}</p>)}
        </div>
      </details>
      {paths.length > 0 && <div className="file-review-step">
        <button type="button" aria-label="Previous affected file" onClick={() => setCursor((index + paths.length - 1) % paths.length)}>‹</button>
        <button type="button" title={paths[index]} onClick={() => onFile(paths[index]!)}>
          {index + 1}/{paths.length} · {paths[index]}
        </button>
        <button type="button" aria-label="Next affected file" onClick={() => setCursor(index + 1)}>›</button>
      </div>}
    </div>}
    <div className="file-die-field">
      <Stage label={item.name+' · '+item.count+' indexed files'} draw={draw} onPick={enter} onBack={up}/>
    </div>
    <div className="file-die-key">
      {report ? <span>Open a marked region to inspect it · Dimmed files have no findings in this scan</span> : <>
      <span>One cell per file</span><i>Rust</i><i>JS</i><i>TS</i><i>CSS</i><i>Other</i>
      <span>Brighter · deeper dependencies</span></>}
    </div>
  </section>;
}
