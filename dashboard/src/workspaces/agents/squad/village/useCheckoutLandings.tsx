import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ProjectWork, RepositorySurvey } from '../model.ts';
import { useScopedRef, useScopedState } from '../scopedState.ts';
import { checkoutLandings } from './checkoutLandings.ts';
import { surveySize, type HomeGate } from './coastalDistrict.ts';

function sameRevision(page: RepositorySurvey, survey: RepositorySurvey) {
  return !page.source && page.checkoutId === survey.checkoutId &&
    page.branch === survey.branch && page.head === survey.head;
}

export function useCheckoutLandings(scope: string, directory: RepositorySurvey | undefined, read: ProjectWork['readMap'],
  homes: readonly HomeGate[]) {
  const survey = directory?.source ? undefined : directory;
  const [offset, setOffset] = useScopedState<number | undefined>(scope, () => undefined);
  const request = useMemo(() => survey && read && offset !== undefined ? { survey, read, offset } : undefined,
    [survey, read, offset]);
  const [result, save] = useState<{ request: NonNullable<typeof request>; page?: RepositorySurvey }>();
  useEffect(() => {
    if (!request) {
      save(undefined);
      return;
    }
    const controller = new AbortController();
    const { survey, read, offset } = request;
    void read({ directory: '', branches: true, offset }, controller.signal).then(page => {
      if (controller.signal.aborted) return;
      save(sameRevision(page, survey) ? { request, page } : { request });
    }, () => {
      if (!controller.signal.aborted) save({ request });
    });
    return () => controller.abort();
  }, [request]);
  const current = request && result?.request === request ? result : undefined;
  const page = request && result?.page && result.request.offset === offset && result.request.read === read &&
    sameRevision(result.page, request.survey) ? result.page : undefined;
  const shown = useMemo(() => {
    if (!page || !survey) return survey;
    if (!current) return { ...survey, tips: [...survey.tips, ...page.tips.filter(tip => !tip.checkoutId)] };
    return offset ? { ...page, tips: [...page.tips, ...survey.tips] } : page;
  }, [survey, page, current, offset]);
  const slots = useScopedRef(scope, () => new Map<string, number>());
  const plan = useMemo(() => checkoutLandings(shown, homes, slots.current), [shown, homes]);
  useLayoutEffect(() => {
    if (survey && (!request || current)) slots.current = plan.slots;
  }, [plan, request, current, survey]);
  const navigation = survey && read && <>
    <button type="button" aria-pressed={offset !== undefined}
      onClick={() => setOffset(offset === undefined ? 0 : undefined)}>Local branches</button>
    {request && (!current ? <small role="status">Reading branches…</small> : !page ?
      <small role="status">Branch list unavailable. Showing surveyed worktrees.</small> : <>
        {request.offset > 0 && <button type="button"
          onClick={() => setOffset(Math.max(0, request.offset - surveySize))}>Previous branches</button>}
        {request.offset + page.tips.length < page.total && <button type="button"
          onClick={() => setOffset(request.offset + surveySize)}>Next branches</button>}
        <small role="status">{page.tips.length ? 'Choose a branch or worktree in Village footpath.' : 'No tips on this page.'}
          {page.partial && ' Partial survey.'}</small>
      </>)}
  </>;
  return { gates: plan.gates, tips: plan.tips, navigation, shown };
}
