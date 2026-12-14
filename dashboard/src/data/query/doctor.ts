import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { DoctorFindingsPayloadV1Schema, type DoctorFindingsPayloadV1 } from '../../contracts/generated.ts';
import { fetchEnvelope, type EnvelopeResult } from './envelope.ts';
import { scopeKey, scopedUrl, useScope, type DashboardScope } from '../scope/store.ts';

const DOCTOR_FINDINGS_URL = '/api/doctor/findings';
const DOCTOR_FINDINGS_REFETCH_MS = 30_000;

/** Scope-keyed so selecting a project cannot serve another project's cached
 * diagnosis while its own read is still in flight. */
function doctorFindingsQueryKey(scope: DashboardScope) {
  return ['doctor', 'findings', scopeKey(scope)] as const;
}

async function fetchDoctorFindings(scope: DashboardScope, signal?: AbortSignal) {
  return fetchEnvelope(
    scopedUrl(scope, DOCTOR_FINDINGS_URL),
    DoctorFindingsPayloadV1Schema,
    { signal },
  );
}

type DoctorFindingsOptions = Omit<
  UseQueryOptions<EnvelopeResult<DoctorFindingsPayloadV1>>,
  'queryKey' | 'queryFn'
>;

export function useDoctorFindings(options?: DoctorFindingsOptions) {
  const scope = useScope((state) => state.scope);
  return useQuery({
    queryKey: doctorFindingsQueryKey(scope),
    queryFn: ({ signal }) => fetchDoctorFindings(scope, signal),
    refetchInterval: DOCTOR_FINDINGS_REFETCH_MS,
    ...options,
  });
}
