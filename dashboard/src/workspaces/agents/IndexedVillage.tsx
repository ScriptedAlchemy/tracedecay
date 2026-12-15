import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { scopedWorkspacePath, type DashboardScope } from '../../data/scope/store';
import { writeCodeLocation } from '../code/codeView';
import { FileSymbols } from '../code/FileSymbols';
import { SquadView } from './squad/SquadView';
import type { SquadViewProps } from './squad/model';

export function IndexedVillage({ scope, projectWork, ...props }: SquadViewProps & { scope: DashboardScope }) {
  const navigate = useNavigate();
  const [file, inspectPath] = useState('');
  const work = useMemo(() => projectWork && { ...projectWork, inspectPath }, [projectWork]);
  return <>
    <SquadView {...props} projectWork={work} />
    {file && projectWork && <FileSymbols path={file} onClose={() => inspectPath('')} onPin={node => {
      const [path, query] = scopedWorkspacePath(scope, 'code').split('?');
      navigate(path + '?' + writeCodeLocation(new URLSearchParams(query), { view: 'cortex', focusId: node.id }));
    }} />}
  </>;
}
