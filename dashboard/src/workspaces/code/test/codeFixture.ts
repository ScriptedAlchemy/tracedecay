import { resolveFixture } from '../../../../stories/fixtures/data.ts';
import { DashboardEnvelopeV1Schema, GraphOverviewPayloadV1Schema, GraphSubgraphPayloadV1Schema } from '../../../contracts/generated.ts';

// The shared overview's hubs have different IDs from its sample subgraph.
// A successful pin requires the server to resolve the requested occurrence.
export function resolveCodeFixture(pathname: string, search: string): unknown {
  const response = resolveFixture(pathname, search);
  const id = new URLSearchParams(search).get('node_id');
  if (pathname !== '/api/plugins/graph/subgraph' || !id) return response;
  const overview = DashboardEnvelopeV1Schema(GraphOverviewPayloadV1Schema)
    .parse(resolveFixture('/api/plugins/graph/overview'));
  const hub = overview.payload.top_connected.find(node => node.id === id);
  if (!hub) return response;
  const slice = DashboardEnvelopeV1Schema(GraphSubgraphPayloadV1Schema).parse(response);
  return { ...slice, payload: { ...slice.payload, seed_id: id, nodes: [hub] } };
}
