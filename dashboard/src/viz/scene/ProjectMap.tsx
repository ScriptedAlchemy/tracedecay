import { useMemo, useState } from 'react';
import { StructureReadV12Schema, type GraphNodeV1, type GraphTotalsV1, type StrataMeasurementV1 } from '../../contracts/generated';
import { useStructure } from '../../data/query/structure';
import { FileSymbols } from '../../workspaces/code/FileSymbols';
import { Stage } from './Stage';
import { fileTree, type District } from './fileMap';
import { silicon } from './silicon';
import './projectMap.css';

export function useProjectMap(enabled: boolean) {
  const read = useStructure<StrataMeasurementV1>(
    ['graph', 'strata'], '/api/plugins/graph/strata', StructureReadV12Schema, { enabled },
  );
  return read.data?.outcome === 'measured' && read.data.measurement.files.length
    ? read.data.measurement : undefined;
}

type Props = {
  measurement: StrataMeasurementV1;
  totals?: GraphTotalsV1 | null;
  onPin: (node: GraphNodeV1) => void;
};

export function ProjectMap({ measurement, totals, onPin }: Props) {
  const [file, setFile] = useState('');
  return <>
    <FileDie measurement={measurement} totals={totals} onFile={setFile} />
    {file && <FileSymbols path={file} onClose={() => setFile('')}
      onPin={node => { setFile(''); onPin(node); }} />}
  </>;
}

export function FileDie({ measurement, totals, onFile }: Omit<Props, 'onPin'> & { onFile: (path: string) => void }) {
  const root = useMemo(() => fileTree(measurement.files), [measurement]);
  const [trail, setTrail] = useState<District[]>([]);
  const [filter, setFilter] = useState('');
  const stack = trail[0] === root ? trail : [root];
  const item = stack.at(-1)!;
  const draw = useMemo(() => silicon(item), [item]);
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
    <div className="file-die-field">
      <Stage label={item.name+' · '+item.count+' indexed files'} draw={draw} onPick={enter} onBack={up}/>
    </div>
    <div className="file-die-key">
      <span>One cell per file</span><i>Rust</i><i>JS</i><i>TS</i><i>CSS</i><i>Other</i>
      <span>Brighter · deeper dependencies</span>
    </div>
  </section>;
}
