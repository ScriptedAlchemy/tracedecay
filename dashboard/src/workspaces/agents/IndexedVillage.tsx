import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { scopedWorkspacePath, type DashboardScope } from '../../data/scope/store';
import { useProjectMapRead } from '../../viz/scene/ProjectMap';
import { reachabilityQuery } from '../../viz/scene/useReachability';
import { writeCodeLocation } from '../code/codeView';
import { FileSymbols } from '../code/FileSymbols';
import { indexSurvey } from './indexSurvey';
import { SquadView } from './squad/SquadView';
import type { ProjectWork, SquadViewProps } from './squad/model';

export function IndexedVillage({ scope, ...props }: SquadViewProps & { scope: DashboardScope }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [file, inspectPath] = useState('');
  const { map, observedAt } = useProjectMapRead(scope.kind === 'project' && typeof ResizeObserver !== 'undefined');
  const projectWork = useMemo((): ProjectWork | undefined => {
    if (!map || scope.kind !== 'project') return;
    const index = indexSurvey(scope.projectId, map, observedAt);
    return {
      inspectPath,
      async readMap(query, signal) { signal.throwIfAborted(); return index.survey(query); },
      readGraph: index.graph(() => queryClient.fetchQuery(reachabilityQuery(scope, map.graph_generation))),
    };
  }, [scope, map, observedAt, queryClient]);
  return <>
    <SquadView {...props} {...(projectWork && { projectWork })} />
    {file && projectWork && <FileSymbols path={file} onClose={() => inspectPath('')} onPin={node => {
      const [path, query] = scopedWorkspacePath(scope, 'code').split('?');
      navigate(path + '?' + writeCodeLocation(new URLSearchParams(query), { view: 'cortex', focusId: node.id }));
    }} />}
  </>;
}
